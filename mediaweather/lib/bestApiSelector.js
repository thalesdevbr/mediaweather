// Best API Selector - MediaWeather
// Lightweight ML: learns the best weather API per region & metric from evaluation history
// Runs entirely in Node.js, no external ML dependencies

const fs = require('fs');
const path = require('path');
const apiAccuracyTracker = require('./apiAccuracyTracker');

const LOCAL_EVAL_CACHE = path.join(__dirname, '..', 'ml-data', 'api-evaluations.json');

const REGIONS = ['Rio de Janeiro', 'Saquarema', 'Arraial do Cabo'];
const METRICS = ['precipitation', 'windSpeed'];
const APIS = ['openMeteo', 'weatherApi', 'average'];

let cachedReport = null;
let cacheTimestamp = null;
const CACHE_TTL_MS = 5 * 60 * 1000;

function loadLocalEvaluations() {
    try {
        if (fs.existsSync(LOCAL_EVAL_CACHE)) {
            const data = JSON.parse(fs.readFileSync(LOCAL_EVAL_CACHE, 'utf8'));
            return Array.isArray(data) ? data : [];
        }
    } catch (err) {
        console.warn('Could not load local evaluation cache:', err.message);
    }
    return [];
}

function saveLocalEvaluation(evaluation) {
    try {
        let data = loadLocalEvaluations();
        data.push(evaluation);
        if (data.length > 1000) data = data.slice(-1000);
        fs.writeFileSync(LOCAL_EVAL_CACHE, JSON.stringify(data, null, 2));
    } catch (err) {
        console.warn('Could not save to local evaluation cache:', err.message);
    }
}
async function getAccuracyReport(region, days = 30) {
    if (cachedReport && cacheTimestamp && (Date.now() - cacheTimestamp < CACHE_TTL_MS)) {
        if (cachedReport.region === region) return cachedReport;
    }

    let evaluations = [];
    let fromFirestore = true;

    try {
        const firestore = apiAccuracyTracker.getDb();
        const cutoffDate = new Date();
        cutoffDate.setDate(cutoffDate.getDate() - days);
        const snapshot = await firestore
            .collection('accuracy_evaluations')
            .where('region', '==', region)
            .where('createdAt', '>=', cutoffDate)
            .orderBy('createdAt', 'desc')
            .get();
        snapshot.forEach(doc => {
            const data = doc.data();
            evaluations.push({ id: doc.id, timestamp: data.metadata?.timestamp, ...data });
        });
    } catch (err) {
        fromFirestore = false;
        const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
        evaluations = loadLocalEvaluations().filter(e =>
            e.region === region &&
            new Date(e.metadata?.timestamp || e.timestamp) >= cutoff
        );
    }

    const report = {
        region,
        period: `${days} days`,
        totalEvaluations: evaluations.length,
        fromFirestore,
        byApi: {}
    };

    APIS.forEach(api => {
        report.byApi[api] = {};
        METRICS.forEach(metric => {
            report.byApi[api][metric] = { correct: 0, incorrect: 0, total: 0, accuracy: 0 };
        });
    });

    evaluations.forEach(eval => {
        APIS.forEach(api => {
            if (!eval[api]) return;
            METRICS.forEach(metric => {
                const m = eval[api][metric];
                if (m?.acertou === undefined || m?.acertou === null) return;
                report.byApi[api][metric].total++;
                if (m.acertou) report.byApi[api][metric].correct++;
                else report.byApi[api][metric].incorrect++;
            });
        });
    });

    APIS.forEach(api => {
        METRICS.forEach(metric => {
            const { correct, total } = report.byApi[api][metric];
            report.byApi[api][metric].accuracy = total > 0 ? Math.round((correct / total) * 100) : 0;
        });
    });

    cachedReport = report;
    cacheTimestamp = Date.now();
    return report;
}

/**
 * Select the best API for a region
 */
async function getBestApi(region) {
    const report = await getAccuracyReport(region);
    const result = {};

    METRICS.forEach(metric => {
        let bestApi = null;
        let bestAccuracy = -1;
        let bestSampleSize = 0;
        const allApis = {};

        APIS.forEach(api => {
            const { accuracy, total } = report.byApi[api][metric];
            allApis[api] = { accuracy, sampleSize: total };
            if (total >= 3 && accuracy > bestAccuracy) {
                bestAccuracy = accuracy;
                bestApi = api;
                bestSampleSize = total;
            }
        });

        if (!bestApi) {
            bestApi = 'average';
            bestAccuracy = allApis.average?.accuracy || 0;
            bestSampleSize = allApis.average?.sampleSize || 0;
        }

        let confidence = 'low';
        if (bestSampleSize >= 10) confidence = 'high';
        else if (bestSampleSize >= 5) confidence = 'medium';

        const sorted = Object.entries(allApis)
            .filter(([_, v]) => v.sampleSize >= 3)
            .sort((a, b) => b[1].accuracy - a[1].accuracy);
        if (sorted.length >= 2) {
            const gap = sorted[0][1].accuracy - sorted[1][1].accuracy;
            if (gap < 5) confidence = 'low';
        }

        result[metric] = {
            bestApi,
            accuracy: bestAccuracy,
            confidence,
            sampleSize: bestSampleSize,
            allApis
        };
    });

    return {
        region,
        timestamp: new Date().toISOString(),
        source: report.fromFirestore ? 'firestore' : 'local-cache',
        totalEvaluations: report.totalEvaluations,
        metrics: result
    };
}

/**
 * Get best API for all regions
 */
async function getBestApiAllRegions() {
    const results = {};
    for (const region of REGIONS) {
        try {
            results[region] = await getBestApi(region);
        } catch (err) {
            console.warn(`Failed to get best API for ${region}:`, err.message);
            results[region] = { error: err.message };
        }
    }
    return results;
}

/**
 * Clear in-memory cache
 */
function clearCache() {
    cachedReport = null;
    cacheTimestamp = null;
}

/**
 * Record an evaluation
 */
function recordEvaluation(region, evaluation) {
    const entry = {
        region,
        ...evaluation,
        metadata: { timestamp: new Date().toISOString(), ...evaluation.metadata },
        createdAt: new Date()
    };
    saveLocalEvaluation(entry);
    clearCache();
}

module.exports = {
    getBestApi,
    getBestApiAllRegions,
    getAccuracyReport,
    recordEvaluation,
    clearCache,
    REGIONS,
    METRICS,
    APIS
};
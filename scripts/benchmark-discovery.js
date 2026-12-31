#!/usr/bin/env node
'use strict';

/**
 * CLI wrapper around lib/discovery/benchmark.js.
 */

const { FROZEN_CORPUS, FROZEN_QUERIES, runBenchmark } = require('../lib/discovery/benchmark');

if (require.main === module) {
  runBenchmark().then(rep => {
    if (process.argv.includes('--json')) {
      console.log(JSON.stringify(rep, null, 2));
    } else {
      console.log(`Discovery Benchmark (${rep.queriesRun} queries, corpus=${rep.corpusSize}, p95=${rep.p95LatencyMs}ms, tokens=${rep.totalTokensBilled})`);
      for (const r of rep.results) {
        console.log(`  - ${r.queryId} [${r.market}]: open=${r.corpusUnique}, dedup=${r.duplicatesRemoved}, P@20=${r.precisionAt20} (${r.hitsInTop20}/${r.returnedTop20}), R@50=${r.recallAt50} (${r.hitsInTop50}/${r.relevantCount})`);
      }
    }
  });
}

module.exports = { FROZEN_CORPUS, FROZEN_QUERIES, runBenchmark };

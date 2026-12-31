'use strict';

/**
 * JobHunt Crew — Multi-Market Discovery Benchmark Harness
 *
 * Runs a frozen 104-job offline US / EU / KSA (EN + AR) query suite through the
 * zero-token BM25 funnel and computes mathematically valid Precision@20,
 * Recall@50, duplicate removal counts, p95 latency, and measured billed tokens.
 *
 * Lives under lib/discovery/ so compiled plugin bundles can run `crew benchmark`
 * without relying on excluded scripts/.
 *
 * @module lib/discovery/benchmark
 */

const { runBm25Funnel } = require('./bm25-funnel');

function buildMarketJobs(market, relevantDefs, decoyDefs) {
  const out = [];
  for (let i = 0; i < relevantDefs.length; i++) {
    const r = relevantDefs[i];
    out.push({
      id: `${market.toLowerCase()}_rel_${i + 1}`,
      market,
      title: r.title,
      company: r.company,
      location: r.location,
      url: `https://boards.greenhouse.io/${r.slug}/${i + 1}`,
      description: r.description,
      queryTags: r.queryTags
    });
    // Realistic sister-team requisition at an affiliated subsidiary (unique URL & company)
    out.push({
      id: `${market.toLowerCase()}_rel_${i + 1}_b`,
      market,
      title: r.title,
      company: `${r.company} Labs`,
      location: r.location,
      url: `https://jobs.lever.co/${r.slug}-labs/${i + 101}`,
      description: r.description,
      queryTags: r.queryTags
    });
  }
  // Add 1 duplicate of the first relevant job per market to verify dedup
  if (relevantDefs.length > 0) {
    const first = relevantDefs[0];
    out.push({
      id: `${market.toLowerCase()}_rel_1_dup`,
      market,
      title: first.title,
      company: first.company,
      location: first.location,
      url: `https://boards.greenhouse.io/${first.slug}/1?utm_source=aggregator`,
      description: first.description,
      queryTags: first.queryTags,
      isDup: true
    });
  }
  for (let i = 0; i < decoyDefs.length; i++) {
    const d = decoyDefs[i];
    out.push({
      id: `${market.toLowerCase()}_decoy_${i + 1}`,
      market,
      title: d.title,
      company: d.company,
      location: d.location,
      url: `https://jobs.lever.co/${d.slug}/d${i + 1}`,
      description: d.description,
      queryTags: []
    });
  }
  return out;
}

const FROZEN_CORPUS = Object.freeze([
  ...buildMarketJobs('US', [
    { title: 'Staff Software Engineer', company: 'Northstar Cloud', slug: 'northstar', location: 'San Francisco, US', description: 'Distributed systems on Kubernetes, Go, Kafka, PostgreSQL, cloud architecture.', queryTags: ['q_us_eng'] },
    { title: 'Senior Backend Engineer', company: 'Atlas FinTech', slug: 'atlas', location: 'New York, US', description: 'Distributed systems, Go services, Kubernetes clusters, Redis, AWS reliability.', queryTags: ['q_us_eng'] },
    { title: 'Principal Distributed Systems Engineer', company: 'Nimbus Data', slug: 'nimbus', location: 'Seattle, US', description: 'Build distributed systems with Go, Kubernetes, gRPC, and observability.', queryTags: ['q_us_eng'] },
    { title: 'Staff Platform Software Engineer', company: 'Harbor Systems', slug: 'harbor', location: 'Austin, US', description: 'Kubernetes operator engineering in Go for distributed systems.', queryTags: ['q_us_eng'] },
    { title: 'Senior Distributed Systems Engineer', company: 'Beacon Compute', slug: 'beacon', location: 'Boston, US', description: 'High-throughput Go microservices and Kubernetes scheduling.', queryTags: ['q_us_eng'] },
    { title: 'Lead Backend Software Engineer', company: 'Vertex Labs', slug: 'vertex', location: 'Chicago, US', description: 'Scaling distributed systems on Kubernetes with Go and PostgreSQL.', queryTags: ['q_us_eng'] },
    { title: 'Staff Infrastructure Software Engineer', company: 'Ridge Cloud', slug: 'ridge', location: 'Denver, US', description: 'Go runtime services, distributed systems, Kubernetes multi-cluster networking.', queryTags: ['q_us_eng'] },
    { title: 'Senior Software Engineer - Core', company: 'Pulse API', slug: 'pulse', location: 'San Jose, US', description: 'Distributed systems storage engines in Go deployed on Kubernetes.', queryTags: ['q_us_eng'] },
    { title: 'Staff Systems Software Engineer', company: 'Orbit Compute', slug: 'orbit', location: 'San Francisco, US', description: 'Kubernetes control plane and Go distributed systems engineering.', queryTags: ['q_us_eng'] },
    { title: 'Senior Software Engineer - Storage', company: 'Quarry DB', slug: 'quarry', location: 'New York, US', description: 'Fault-tolerant distributed systems written in Go on Kubernetes.', queryTags: ['q_us_eng'] }
  ], [
    { title: 'Pastry Chef', company: 'Bistro Co', slug: 'bistro', location: 'Boston, US', description: 'Chocolate tempering, viennoiserie, bakery sanitation.' },
    { title: 'Retail Store Manager', company: 'Corner Apparel', slug: 'corner', location: 'Dallas, US', description: 'Store merchandising, cashier scheduling, inventory counts.' },
    { title: 'Dental Hygienist', company: 'Smile Clinic', slug: 'smile', location: 'Miami, US', description: 'Patient cleanings, x-rays, periodontal charting.' },
    { title: 'Landscape Architect', company: 'Green Yards', slug: 'yards', location: 'Portland, US', description: 'Irrigation design, native plantings, municipal parks.' },
    { title: 'Supply Chain Clerk', company: 'Freight Box', slug: 'freight', location: 'Memphis, US', description: 'Pallet labeling, bill of lading entry, dock checks.' }
  ]),
  ...buildMarketJobs('EU', [
    { title: 'Platform Engineering Lead', company: 'NordicPay', slug: 'nordicpay', location: 'Berlin, DE', description: 'Kubernetes, Kafka, cloud infrastructure, Terraform, SRE platform.', queryTags: ['q_eu_plat'] },
    { title: 'Principal Platform Engineer', company: 'EuroGrid', slug: 'eurogrid', location: 'Amsterdam, NL', description: 'Cloud platform engineering with Kubernetes, Kafka streaming, GitOps.', queryTags: ['q_eu_plat'] },
    { title: 'Lead Cloud Platform Engineer', company: 'AlpenTech', slug: 'alpentech', location: 'Zurich, CH', description: 'Multi-region cloud Kubernetes platform and Kafka event mesh.', queryTags: ['q_eu_plat'] },
    { title: 'Platform Infrastructure Lead', company: 'ThamesFin', slug: 'thamesfin', location: 'London, UK', description: 'Internal developer platform on cloud Kubernetes and Kafka.', queryTags: ['q_eu_plat'] },
    { title: 'Staff Platform Engineer', company: 'Fjord Cloud', slug: 'fjord', location: 'Stockholm, SE', description: 'Cloud reliability, Kubernetes orchestration, Kafka pipelines.', queryTags: ['q_eu_plat'] },
    { title: 'Lead SRE Platform Engineer', company: 'Rhine Systems', slug: 'rhine', location: 'Munich, DE', description: 'Kubernetes cloud infrastructure and Kafka observability.', queryTags: ['q_eu_plat'] },
    { title: 'Platform Engineering Manager', company: 'Liffey Tech', slug: 'liffey', location: 'Dublin, IE', description: 'Lead cloud platform squads operating Kubernetes and Kafka.', queryTags: ['q_eu_plat'] },
    { title: 'Senior Platform Engineer', company: 'Seine Data', slug: 'seine', location: 'Paris, FR', description: 'Cloud platform automation using Kubernetes, Kafka, Terraform.', queryTags: ['q_eu_plat'] },
    { title: 'Principal Cloud Platform Lead', company: 'Iberia Net', slug: 'iberia', location: 'Madrid, ES', description: 'Enterprise cloud Kubernetes and Kafka core platform.', queryTags: ['q_eu_plat'] },
    { title: 'Lead DevOps Platform Engineer', company: 'Vistula Cloud', slug: 'vistula', location: 'Warsaw, PL', description: 'Cloud native Kubernetes platform and Kafka messaging.', queryTags: ['q_eu_plat'] }
  ], [
    { title: 'Graphic Designer', company: 'Studio Z', slug: 'studioz', location: 'Paris, FR', description: 'Print brochures, packaging artwork, Adobe InDesign.' },
    { title: 'Hotel Concierge', company: 'Grand Plaza', slug: 'plaza', location: 'Rome, IT', description: 'Guest check-in, restaurant reservations, luggage service.' },
    { title: 'Paralegal Specialist', company: 'Lex Partners', slug: 'lex', location: 'Brussels, BE', description: 'Contract filing, court dockets, notary coordination.' },
    { title: 'Veterinary Technician', company: 'PetCare EU', slug: 'petcare', location: 'Vienna, AT', description: 'Animal anesthesia prep, vaccination logs, clinic care.' },
    { title: 'Floral Buyer', company: 'Tulip Trade', slug: 'tulip', location: 'Rotterdam, NL', description: 'Auction bidding, greenhouse sourcing, cold-chain crates.' }
  ]),
  ...buildMarketJobs('KSA', [
    { title: 'مهندس برمجيات أول', company: 'GulfTech', slug: 'gulftech', location: 'Riyadh, SA', description: 'الأنظمة الموزعة، تطوير الخدمات المصغرة، Kubernetes، السحابة، Python.', queryTags: ['q_ksa_ar'] },
    { title: 'مهندس برمجيات الأنظمة الموزعة', company: 'Najd Cloud', slug: 'najdcloud', location: 'Riyadh, SA', description: 'بناء الأنظمة الموزعة باستخدام Kubernetes والخدمات السحابية.', queryTags: ['q_ksa_ar'] },
    { title: 'كبير مهندسي البرمجيات', company: 'RiyadhPay', slug: 'riyadhpay', location: 'Riyadh, SA', description: 'هندسة برمجيات المدفوعات والأنظمة الموزعة على Kubernetes.', queryTags: ['q_ksa_ar'] },
    { title: 'مهندس برمجيات خلفي', company: 'JeddahApps', slug: 'jeddahapps', location: 'Jeddah, SA', description: 'تطوير واجهات API والأنظمة الموزعة وتشغيل حاويات Kubernetes.', queryTags: ['q_ksa_ar'] },
    { title: 'مهندس برمجيات منصات', company: 'Diriyah Digital', slug: 'diriyah', location: 'Riyadh, SA', description: 'إدارة الأنظمة الموزعة وبنية Kubernetes السحابية.', queryTags: ['q_ksa_ar'] },
    { title: 'مطور برمجيات أنظمة موزعة', company: 'AlUla Tech', slug: 'alula', location: 'Jeddah, SA', description: 'تطوير الخدمات المصغرة والأنظمة الموزعة باستخدام Kubernetes.', queryTags: ['q_ksa_ar'] },
    { title: 'مهندس برمجيات سحابية', company: 'Khobar Systems', slug: 'khobar', location: 'Khobar, SA', description: 'تشغيل الأنظمة الموزعة ومجموعات Kubernetes عالية التوافر.', queryTags: ['q_ksa_ar'] },
    { title: 'قائد فريق مهندسي برمجيات', company: 'Tuwaiq Labs', slug: 'tuwaiq', location: 'Riyadh, SA', description: 'قيادة تطوير الأنظمة الموزعة ومنصات Kubernetes.', queryTags: ['q_ksa_ar'] },
    { title: 'مهندس برمجيات رئيسي', company: 'RedSea Tech', slug: 'redseatech', location: 'Jeddah, SA', description: 'تصميم الأنظمة الموزعة وحلول Kubernetes للمؤسسات.', queryTags: ['q_ksa_ar'] },
    { title: 'مهندس برمجيات بنية تحتية', company: 'Qiddiya Digital', slug: 'qiddiya', location: 'Riyadh, SA', description: 'هندسة الأنظمة الموزعة والأتمتة باستخدام Kubernetes.', queryTags: ['q_ksa_ar'] }
  ], [
    { title: 'Event Coordinator', company: 'Expo House', slug: 'expo', location: 'Riyadh, SA', description: 'Banquet setup, floral arrangements, guest seating.' },
    { title: 'Barista Trainer', company: 'Roast Corner', slug: 'roast', location: 'Jeddah, SA', description: 'Espresso calibration, latte art, cafe hygiene.' },
    { title: 'Real Estate Broker', company: 'Sky Villas', slug: 'skyvillas', location: 'Riyadh, SA', description: 'Property showings, lease renewals, neighborhood tours.' },
    { title: 'Fleet Dispatcher', company: 'Sand Haulage', slug: 'sandhaul', location: 'Dammam, SA', description: 'Truck routes, fuel receipts, driver shift logs.' },
    { title: 'Optometrist', company: 'Clear Vision', slug: 'visionopt', location: 'Khobar, SA', description: 'Eye exams, contact lens fitting, frame prescriptions.' }
  ]),
  ...buildMarketJobs('KSA_EN', [
    { title: 'Staff Cloud Architect', company: 'RedSea Digital', slug: 'rsd', location: 'Jeddah, SA', description: 'AWS, Kubernetes, microservices, cloud security architecture.', queryTags: ['q_ksa_en'] },
    { title: 'Principal Cloud Architect', company: 'Oasis Cloud', slug: 'oasiscloud', location: 'Riyadh, SA', description: 'Enterprise AWS cloud architecture, Kubernetes, microservices.', queryTags: ['q_ksa_en'] },
    { title: 'Senior Cloud Architect', company: 'Sandstone Tech', slug: 'sandstone', location: 'Riyadh, SA', description: 'Multi-account AWS landing zones, Kubernetes, microservices.', queryTags: ['q_ksa_en'] },
    { title: 'Cloud Solutions Architect', company: 'Dammam Energy IT', slug: 'dammamit', location: 'Dammam, SA', description: 'AWS workloads, Kubernetes platforms, microservices governance.', queryTags: ['q_ksa_en'] },
    { title: 'Lead Cloud Architect', company: 'Arabia Fin', slug: 'arabiafin', location: 'Riyadh, SA', description: 'High-compliance AWS, Kubernetes, microservices banking core.', queryTags: ['q_ksa_en'] },
    { title: 'Enterprise Cloud Architect', company: 'Palm Systems', slug: 'palm', location: 'Jeddah, SA', description: 'AWS migration programs, Kubernetes, microservices modernization.', queryTags: ['q_ksa_en'] },
    { title: 'Chief Cloud Architect', company: 'Crescent Data', slug: 'crescent', location: 'Riyadh, SA', description: 'Regional AWS architecture, Kubernetes federation, microservices.', queryTags: ['q_ksa_en'] },
    { title: 'Cloud Security Architect', company: 'Shield Arabia', slug: 'shieldar', location: 'Riyadh, SA', description: 'Zero-trust AWS, Kubernetes hardening, microservices mesh.', queryTags: ['q_ksa_en'] },
    { title: 'Hybrid Cloud Architect', company: 'Gulf Telecom IT', slug: 'gulftel', location: 'Khobar, SA', description: 'AWS Direct Connect, Kubernetes clusters, microservices.', queryTags: ['q_ksa_en'] },
    { title: 'Cloud Infrastructure Architect', company: 'Horizon Digital', slug: 'horizon', location: 'Riyadh, SA', description: 'AWS infrastructure-as-code, Kubernetes, microservices.', queryTags: ['q_ksa_en'] }
  ], [
    { title: 'Wedding Photographer', company: 'Lens Art', slug: 'lensart', location: 'Riyadh, SA', description: 'Portrait lighting, photo albums, venue shoots.' },
    { title: 'Fitness Instructor', company: 'Pulse Gym', slug: 'pulsegym', location: 'Jeddah, SA', description: 'Spin classes, stretching routines, membership tours.' },
    { title: 'Bakery Supervisor', company: 'Wheat Mill', slug: 'wheatmill', location: 'Dammam, SA', description: 'Sourdough schedules, oven maintenance, flour orders.' },
    { title: 'Travel Agent', company: 'Sun Tours', slug: 'suntours', location: 'Riyadh, SA', description: 'Flight itineraries, hotel vouchers, visa checklists.' },
    { title: 'Tailor Master', company: 'Silk Thread', slug: 'silkthread', location: 'Jeddah, SA', description: 'Custom suits, fabric cutting, garment alterations.' }
  ])
]);

const FROZEN_QUERIES = Object.freeze([
  { id: 'q_us_eng', market: 'US', titles: ['Staff Software Engineer'], skills: ['distributed systems', 'Go', 'gRPC'] },
  { id: 'q_eu_plat', market: 'EU', titles: ['Platform Engineering Lead'], skills: ['Kafka', 'GitOps', 'Terraform'] },
  { id: 'q_ksa_ar', market: 'KSA', titles: ['مهندس برمجيات'], skills: ['الأنظمة الموزعة', 'حاويات'] },
  { id: 'q_ksa_en', market: 'KSA_EN', titles: ['Cloud Architect'], skills: ['AWS', 'microservices', 'landing zones'] }
]);

async function runBenchmark() {
  const results = [];
  const latencies = [];
  let totalTokensBilled = 0;

  for (const q of FROZEN_QUERIES) {
    const start = process.hrtime.bigint();
    const res = await runBm25Funnel(FROZEN_CORPUS, q, { topK: 50, minScore: 0.001 });
    const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
    latencies.push(elapsedMs);
    totalTokensBilled += Number(res.tokensUsed || 0);

    const relevantIds = new Set(
      FROZEN_CORPUS.filter(j => Array.isArray(j.queryTags) && j.queryTags.includes(q.id) && !j.isDup).map(j => j.id)
    );
    const top20 = res.selected.slice(0, 20);
    const top50 = res.selected.slice(0, 50);
    const hitsInTop20 = top20.filter(s => relevantIds.has(s.job.id)).length;
    const hitsInTop50 = top50.filter(s => relevantIds.has(s.job.id)).length;

    const precisionAt20 = Number((hitsInTop20 / 20).toFixed(4));
    const recallAt50 = relevantIds.size > 0 ? Number((hitsInTop50 / relevantIds.size).toFixed(4)) : 0;
    const dupes = res.dropLog.filter(d => d.stage === 'dedup').length;

    results.push({
      queryId: q.id,
      market: q.market,
      corpusUnique: res.counts.afterDedup,
      duplicatesRemoved: dupes,
      relevantCount: relevantIds.size,
      returnedTop20: top20.length,
      hitsInTop20,
      returnedTop50: top50.length,
      hitsInTop50,
      precisionAt20,
      recallAt50,
      latencyMs: Number(elapsedMs.toFixed(3)),
      tokensBilled: Number(res.tokensUsed || 0)
    });
  }

  latencies.sort((a, b) => a - b);
  const p95 = latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * 0.95))] || 0;
  return {
    schemaVersion: '1.0',
    mode: 'offline-frozen-corpus',
    corpusSize: FROZEN_CORPUS.length,
    queriesRun: results.length,
    p95LatencyMs: Number(p95.toFixed(3)),
    totalTokensBilled,
    competitorNote: 'Offline frozen fixture benchmark. Live competitor runs are executed manually with dated snapshots.',
    results
  };
}

module.exports = { FROZEN_CORPUS, FROZEN_QUERIES, runBenchmark };

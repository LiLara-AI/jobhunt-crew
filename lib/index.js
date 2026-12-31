'use strict';

/**
 * JobHunt Crew Core Entry Point
 * @module jobhunt-crew
 */

const { VERSION } = require('./cli/shared'); // not ../bin: the Claude bundle ships bin/ as cli/
const ledgerModule = require('./ledger/ledger');
const reducerModule = require('./ledger/reducer');
const lockModule = require('./ledger/lock');
const honestCv = require('./honest-cv');
const discovery = require('./discovery');
const commandCenterServer = require('./command-center/server');
const commandCenterExporter = require('./command-center/exporter');
const backup = require('./operational/backup');
const alerts = require('./operational/alerts');
const retrospective = require('./operational/retrospective');
const diagnostics = require('./operational/diagnostics');
const contacts = require('./operational/contacts');
const migrateLegacy = require('./operational/migrate-legacy');
const careerIntelligence = require('./operational/career-intelligence');
const turbo = require('./turbo/loader');
const outreach = require('./crew/outreach');
const interviewStoryBank = require('./crew/interview-story-bank');
const interviewSuite = require('./crew/interview-suite');
const ksaOffer = require('./crew/ksa-offer');
const offerAdvisor = require('./crew/offer-advisor');
const emailAndPitch = require('./crew/email-and-pitch');
const cadence = require('./crew/cadence');

const ledger = {
  ...ledgerModule,
  ...reducerModule,
  ...lockModule
};

const commandCenter = {
  ...commandCenterServer,
  ...commandCenterExporter,
  server: commandCenterServer,
  exporter: commandCenterExporter
};

const operational = {
  ...backup,
  ...alerts,
  ...retrospective,
  ...diagnostics,
  ...contacts,
  ...migrateLegacy,
  backup,
  alerts,
  retrospective,
  diagnostics,
  contacts,
  migrateLegacy,
  careerIntelligence
};

const crew = {
  ...outreach,
  ...interviewStoryBank,
  ...interviewSuite,
  ...ksaOffer,
  ...offerAdvisor,
  ...emailAndPitch,
  ...cadence,
  outreach,
  interviewStoryBank,
  interviewSuite,
  ksaOffer,
  offerAdvisor,
  emailAndPitch,
  cadence
};

module.exports = {
  VERSION,
  name: 'jobhunt-crew',
  ledger,
  honestCv,
  discovery,
  commandCenter,
  operational,
  crew,
  contacts,
  turbo
};

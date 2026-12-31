'use strict';

/**
 * JobHunt Crew — STAR+R Interview Story Bank & Pack Generator
 *
 * Implements:
 * - Situation, Task, Action, Result + Reflection (STAR+R) behavioral story model.
 * - Deterministic claim binding ([C-xx] / [CLM-xxx]) against Candidate Dossier.
 * - Metric and employer integrity enforcement (zero fabrication).
 * - Confirmation gating (blocks unconfirmed claims from finalized packs).
 * - Automated interview-pack.md compilation on interview invite signals.
 *
 * @module lib/crew/interview-story-bank
 */

class StarRStoryBank {
  /**
   * @param {Object} [dossier] Candidate dossier JSON
   */
  constructor(dossier = {}) {
    this.dossier = dossier || {};
    this.stories = new Map();

    if (Array.isArray(this.dossier.storyBank)) {
      for (const s of this.dossier.storyBank) {
        this.addStory(s);
      }
    } else if (Array.isArray(this.dossier.stories)) {
      for (const s of this.dossier.stories) {
        this.addStory(s);
      }
    }
  }

  /**
   * Validates story structural integrity and deterministic claim binding.
   * @param {Object} story
   * @returns {Object} Validated story record
   */
  validateStory(story) {
    if (!story || typeof story !== 'object') {
      throw new Error('Story must be a non-empty object');
    }

    const requiredFields = ['situation', 'task', 'action', 'result', 'reflection'];
    for (const f of requiredFields) {
      if (!story[f] || typeof story[f] !== 'string' || story[f].trim().length === 0) {
        throw new Error(`Missing or empty required STAR+R field: "${f}"`);
      }
    }

    if (!story.claimId) {
      throw new Error('Story must have a claimId bound to candidate dossier');
    }

    // Claim binding check — fail closed if dossier has no claims or claimId is unknown!
    const { filterVisibleClaims, claimHasConfirmMarker } = require('../honest-cv/dossier');
    const claims = Array.isArray(this.dossier.claims) ? this.dossier.claims : [];
    if (claims.length === 0) {
      throw new Error(`UNBOUND_STORY_CLAIM_ERROR: Candidate dossier has no claims to verify "${story.claimId}"`);
    }
    const cleanRef = String(story.claimId).replace(/^\[|\]$/g, '').trim();
    const boundClaim = claims.find(c => {
      const ids = [c.id, c.claimId, c.tag].filter(Boolean).map(v => String(v).replace(/^\[|\]$/g, '').trim());
      return ids.includes(cleanRef);
    });
    if (!boundClaim) {
      throw new Error(`UNBOUND_STORY_CLAIM_ERROR: Claim "${story.claimId}" not found in candidate dossier`);
    }
    const visAllowed = filterVisibleClaims({ claims: [boundClaim] }, { allowAsk: story.allowAsk }).visible.length > 0;
    if (!visAllowed) {
      throw new Error(`VISIBILITY_BLOCKED_CLAIM_ERROR: Claim "${story.claimId}" is hidden or requires ask consent`);
    }

    // Check employer integrity
    if (story.employerId && boundClaim.employerId && story.employerId !== boundClaim.employerId) {
      throw new Error(`EMPLOYER_MISMATCH_ERROR: Story employer "${story.employerId}" does not match claim employer "${boundClaim.employerId}"`);
    }

    // Check metric consistency with exact normalized value + unit + direction matching (blocks "80ms" vs "180ms", "40" vs "40%", "-20%" vs "20%", "5 million" vs "5 billion", "3 weeks" vs "3 years", "40" vs "40 million")
    const parseMetric = (raw) => {
      const s = String(raw || '').trim().toLowerCase().replace(/,/g, '');
      const m = s.match(/^([+\-−]?)\s*(\$|€|£|sar|aed|usd|eur|gbp)?\s*(\d+(?:\.\d+)?)\s*(.*)$/i);
      if (!m) return { raw: s, numeric: null, unit: '', sign: '+' };
      let val = Number(m[3]);
      const curr = m[2] ? m[2].trim().toLowerCase() : '';
      let tail = (m[4] || '').trim().toLowerCase().replace(/\s+/g, ' ');
      const scaleMatch = tail.match(/^(?:(%|٪)(?=\s|$)|((?:percent|k|thousand|m|mn|million|b|bn|billion))\b)(.*)$/i);
      if (scaleMatch) {
        const tok = (scaleMatch[1] || scaleMatch[2]).toLowerCase();
        const rest = (scaleMatch[3] || '').trim();
        if (tok === 'k' || tok === 'thousand') { val *= 1e3; tail = rest; }
        else if (tok === 'm' || tok === 'mn' || tok === 'million') { val *= 1e6; tail = rest; }
        else if (tok === 'b' || tok === 'bn' || tok === 'billion') { val *= 1e9; tail = rest; }
        else if (tok === '%' || tok === '٪' || tok === 'percent') { tail = rest ? `% ${rest}` : '%'; }
      }
      const unitAliases = {
        sec: 's', secs: 's', second: 's', seconds: 's',
        min: 'min', mins: 'min', minute: 'min', minutes: 'min',
        hr: 'h', hrs: 'h', hour: 'h', hours: 'h',
        day: 'd', days: 'd',
        wk: 'w', wks: 'w', week: 'w', weeks: 'w',
        mo: 'mo', mos: 'mo', month: 'mo', months: 'mo',
        yr: 'yr', yrs: 'yr', year: 'yr', years: 'yr',
        percent: '%', '٪': '%'
      };
      // Normalize single-word alias while preserving multi-word qualifiers (e.g. "40% cost" vs "40% revenue")
      let unit = tail;
      if (unitAliases[tail]) unit = unitAliases[tail];
      if (curr) unit = unit ? `${curr}:${unit}` : curr;
      const sign = m[1] === '−' || m[1] === '-' ? '-' : '+';
      return { raw: s, numeric: Number.isFinite(val) ? val : null, unit, sign };
    };
    const metricMatches = (storyM, declaredM) => {
      const a = parseMetric(storyM);
      const b = parseMetric(declaredM);
      if (a.raw === b.raw) return true;
      if (a.numeric !== null && b.numeric !== null) {
        if (Math.abs(a.numeric - b.numeric) > 1e-9) return false;
        if (a.unit !== b.unit) return false;
        if (a.sign !== b.sign) return false;
        return true;
      }
      return false;
    };

    const declaredMetrics = Array.isArray(boundClaim.metrics) ? boundClaim.metrics : [];
    if (story.metrics && Array.isArray(story.metrics)) {
      for (const sm of story.metrics) {
        const matches = declaredMetrics.some(dm => metricMatches(sm, dm));
        if (!matches) {
          throw new Error(`UNBOUND_STORY_METRIC_ERROR: Story result contains metric "${sm}" not declared in bound claim "${boundClaim.id || boundClaim.claimId}"`);
        }
      }
    }

    // Confirmation gating (fail closed on CONFIRM, pendingConfirmation, or any non-VERIFIED status on claim OR story)
    const st = boundClaim.status !== undefined && boundClaim.status !== null ? String(boundClaim.status).trim().toUpperCase() : '';
    const storyTextBlob = [story.title, story.situation, story.task, story.action, story.result, story.reflection]
      .filter(Boolean)
      .join(' ');
    const storyStatusInvalid = story.status !== undefined && !['VERIFIED', 'CONFIRMED'].includes(String(story.status === null ? '' : story.status).trim().toUpperCase());
    const boundClaimHasConfirm = claimHasConfirmMarker(boundClaim);
    const storyUnconfirmed = (
      st !== 'VERIFIED' ||
      boundClaim.needsConfirmation ||
      boundClaim.pendingConfirmation === true ||
      boundClaimHasConfirm ||
      story.confirmed === false ||
      story.pendingConfirmation === true ||
      storyStatusInvalid ||
      /\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(storyTextBlob)
    );
    if (storyUnconfirmed) {
      story.status = 'DRAFT_PENDING_CONFIRMATION';
      story.confirmed = false;
    } else {
      story.status = story.status || 'CONFIRMED';
      story.confirmed = true;
    }

    story.rubric = StarRStoryBank.scoreStory(story);
    return story;
  }

  /**
   * Scores a story on five dimensions, each 0-5 points (25 total).
   * Scoring is deterministic text analysis only: length bands, quantified
   * evidence, ownership language, sequenced actions, and a forward-looking
   * reflection. It never invents content; it only grades what is present.
   */
  static scoreStory(story) {
    const text = field => (story && typeof story[field] === 'string' ? story[field].trim() : '');
    const wordCount = value => (value ? value.split(/\s+/).filter(Boolean).length : 0);
    const lengthPoints = words => (words === 0 ? 0 : words < 6 ? 1 : words < 12 ? 2 : words < 25 ? 3 : 4);
    const hasNumber = value => /\d/.test(value);
    const hasMetricShape = value => /(\d+(\.\d+)?\s*(%|percent|x\b|ms\b|s\b|rps|users|engineers|nodes|days|hours)|\$|SAR|AED|\d{1,3}(,\d{3})+)/i.test(value);

    const situationText = text('situation');
    const taskText = text('task');
    const actionText = text('action');
    const resultText = text('result');
    const reflectionText = text('reflection');

    // Situation: enough context, plus a concrete constraint or scale signal.
    let situation = lengthPoints(wordCount(situationText));
    if (hasNumber(situationText) || /\b(deadline|outage|failure|risk|constraint|pressure|scale|incident)\b/i.test(situationText)) situation += 1;

    // Task: a defined goal, ideally with ownership and a target.
    let task = lengthPoints(wordCount(taskText));
    if (/\b(I|my|own|lead|responsible|tasked|goal|target)\b/i.test(taskText) || hasNumber(taskText)) task += 1;

    // Action: sequenced, first-person steps read stronger than a summary.
    let action = lengthPoints(wordCount(actionText));
    const stepSignals = (actionText.match(/\b(then|first|next|finally|and|before|after)\b/gi) || []).length;
    if (stepSignals >= 2 || /\bI\b/.test(actionText)) action += 1;

    // Result: quantified outcomes are the whole point of the format.
    let result = lengthPoints(wordCount(resultText));
    if (hasMetricShape(resultText)) result += 1;
    else if (hasNumber(resultText)) result += 0.5;
    if (story && Array.isArray(story.metrics) && story.metrics.length > 0 && result < 5) result = Math.min(5, result + 0.5);

    // Reflection: a lesson carried forward, not a restatement.
    let reflection = lengthPoints(wordCount(reflectionText));
    if (/\b(learn|lesson|next time|in future|going forward|would|now I|changed how)\b/i.test(reflectionText)) reflection += 1;

    const cap = value => Math.max(0, Math.min(5, Number(value.toFixed(1))));
    const dimensions = {
      situation: cap(situation),
      task: cap(task),
      action: cap(action),
      result: cap(result),
      reflection: cap(reflection)
    };
    const total = Number(Object.values(dimensions).reduce((sum, v) => sum + v, 0).toFixed(1));
    const maxTotal = 25;
    const percentage = Math.round((total / maxTotal) * 100);
    const weakest = Object.entries(dimensions).sort((a, b) => a[1] - b[1])[0][0];
    const grade = percentage >= 80 ? 'STRONG' : percentage >= 60 ? 'READY' : percentage >= 40 ? 'DEVELOPING' : 'NEEDS_WORK';

    return { dimensions, total, maxTotal, percentage, grade, weakestDimension: weakest };
  }

  scoreStory(story) {
    return StarRStoryBank.scoreStory(story);
  }

  /**
   * Adds and indexes a validated story in the story bank.
   */
  addStory(story) {
    const validated = this.validateStory(story);
    const id = validated.id || `story_${this.stories.size + 1}`;
    validated.id = id;
    this.stories.set(id, validated);
    return validated;
  }

  /**
   * Retrieves matching stories for a target job record.
   */
  getStoriesForRole(jobRecord) {
    const list = Array.isArray(jobRecord) ? jobRecord : Array.from(this.stories.values());
    // Strongest confirmed stories first, by rubric total.
    return list
      .filter(s => s.confirmed !== false && s.status !== 'DRAFT_PENDING_CONFIRMATION')
      .slice()
      .sort((a, b) => {
        const scoreA = a.rubric ? a.rubric.total : StarRStoryBank.scoreStory(a).total;
        const scoreB = b.rubric ? b.rubric.total : StarRStoryBank.scoreStory(b).total;
        return scoreB - scoreA;
      });
  }

  /**
   * Compiles complete interview-pack.md preparation guide.
   * @param {Object} jobRecord
   * @param {Array<string>} [selectedStoryIds]
   * @returns {Object} Compiled interview pack
   */
  generateInterviewPack(jobRecord = {}, selectedStoryIds = null) {
    const company = jobRecord.company || 'Target Enterprise';
    const title = jobRecord.title || 'Target Role';

    let matchedStories = [];
    if (selectedStoryIds && Array.isArray(selectedStoryIds)) {
      matchedStories = selectedStoryIds
        .map(id => this.stories.get(id))
        .filter(s => s && s.confirmed !== false && s.status !== 'DRAFT_PENDING_CONFIRMATION');
    } else {
      matchedStories = this.getStoriesForRole(jobRecord).slice(0, 4);
    }

    const lines = [];
    lines.push(`# Interview Preparation Pack: ${title} @ ${company}\n`);
    lines.push(`**Compiled On:** ${new Date().toISOString()}`);
    lines.push(`**Target Company:** ${company}`);
    lines.push(`**Target Role:** ${title}\n`);
    lines.push('---\n');

    lines.push('## 1. Mapped STAR+R Behavioral Stories (Truth-Anchored)\n');
    if (matchedStories.length === 0) {
      lines.push('*No confirmed STAR+R stories mapped. Verify candidate claims in dossier to activate story bank.*\n');
    } else {
      for (let i = 0; i < matchedStories.length; i++) {
        const s = matchedStories[i];
        lines.push(`### Story ${i + 1}: ${s.title || 'Key Achievement'} (Claim: \`[${s.claimId}]\`)`);
        lines.push(`- **Situation (S):** ${s.situation}`);
        lines.push(`- **Task (T):** ${s.task}`);
        lines.push(`- **Action (A):** ${s.action}`);
        lines.push(`- **Result (R):** ${s.result}`);
        lines.push(`- **Reflection (+R):** ${s.reflection}`);
        const rubric = s.rubric || StarRStoryBank.scoreStory(s);
        const d = rubric.dimensions;
        lines.push(`- **Rubric:** ${rubric.total}/${rubric.maxTotal} (${rubric.percentage}%, ${rubric.grade}) — S:${d.situation} T:${d.task} A:${d.action} R:${d.result} +R:${d.reflection}; weakest: ${rubric.weakestDimension}\n`);
      }
    }

    lines.push('---\n');
    lines.push('## 2. Anticipated Behavioral & Technical Questions\n');
    // Role-neutral on purpose: the pack is built for any profession, not only engineering.
    lines.push('1. **Pressure & Recovery:** "Tell me about a serious problem you diagnosed and resolved under time pressure. What did you do first?"');
    lines.push('2. **Trade-offs:** "Describe a time a deadline conflicted with doing the work the way you thought was right. How did you decide?"');
    lines.push('3. **Cross-Functional Influence:** "How do you get other teams to agree on a priority that costs them time?"\n');

    lines.push('---\n');
    lines.push('## 3. High-Leverage Reverse-Interview Questions (For Interviewer)\n');
    lines.push('1. "How does the team decide between fixing long-standing problems and delivering new work?"');
    lines.push('2. "When something goes wrong in this role, what does the review afterwards look like?"');
    lines.push('3. "What is the single most critical capability or outcome this hire must achieve in their first 90 days?"\n');

    const markdown = lines.join('\n');

    return {
      company,
      role: title,
      storiesCount: matchedStories.length,
      storyScores: matchedStories.map(s => ({
        storyId: s.id,
        claimId: s.claimId,
        rubric: s.rubric || StarRStoryBank.scoreStory(s)
      })),
      markdown
    };
  }

  /**
   * Deterministic story provenance check (v0.7.0 F1).
   * Verifies claim binding, visibility, exact normalized metric/unit/direction
   * parity, and runs ClaimVerifier over the story text against the dossier.
   */
  static verifyStoryProvenance(dossier, story) {
    const bank = new StarRStoryBank({});
    bank.dossier = dossier || {};
    const copy = story && typeof story === 'object' ? { ...story } : {};
    const issues = [];
    let validated = null;
    try {
      validated = bank.validateStory(copy);
    } catch (err) {
      issues.push({ code: 'STORY_BINDING_FAILED', message: err.message });
    }
    let claimAudit = null;
    try {
      const { ClaimVerifier } = require('../honest-cv/verify-claims');
      const storyText = [copy.situation, copy.task, copy.action, copy.result].filter(Boolean).join('. ');
      claimAudit = ClaimVerifier.verifyDraft(dossier || {}, storyText, {
        claimIds: copy.claimId ? [copy.claimId] : [],
        allowAsk: copy.allowAsk
      });
      if (!claimAudit.passed) {
        for (const v of claimAudit.violations || []) {
          issues.push({ code: v.code || 'UNVERIFIED_CLAIM', message: v.details || 'Unverified claim in story' });
        }
      }
    } catch (err) {
      issues.push({ code: 'CLAIM_AUDIT_ERROR', message: err.message });
    }
    return {
      passed: issues.length === 0 && Boolean(validated && validated.confirmed === true),
      confirmed: Boolean(validated && validated.confirmed === true),
      claimId: copy.claimId || null,
      status: validated ? validated.status : 'INVALID',
      issues,
      claimAudit
    };
  }
}

module.exports = {
  StarRStoryBank
};

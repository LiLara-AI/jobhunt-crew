'use strict';

/**
 * JobHunt Crew — Claude Code & Cowork Plugin Compiler
 *
 * Compiles primary source modules into an installable Claude plugin bundle
 * adhering to strict Claude Desktop / CLI validator specifications.
 *
 * @module lib/compiler/claude-plugin
 */

const fs = require('fs');
const path = require('path');
const { MiniZipBuilder } = require('../honest-cv/doc-generator');

// Folder the CLI entry scripts ship in inside the Claude bundle (claude.ai rejects bin/).
const BUNDLE_CLI_DIR = 'cli';

class ClaudePluginCompiler {
  constructor(options = {}) {
    this.workspaceDir = options.workspaceDir ? path.resolve(options.workspaceDir) : path.resolve(__dirname, '../..');
    this.outDir = options.outDir ? path.resolve(options.outDir) : path.join(this.workspaceDir, 'dist', 'claude-plugin');
    this.version = options.version || this._getPackageVersion();
    this.clean = options.clean !== false;
    this.zip = options.zip === true;
    this.zipPath = options.zipPath ? path.resolve(options.zipPath) : path.join(path.dirname(this.outDir), 'jobhunt-crew-plugin.zip');
  }

  _getPackageVersion() {
    try {
      const pkgPath = path.join(this.workspaceDir, 'package.json');
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      return pkg.version || '0.1.0';
    } catch (_) {
      return '0.1.0';
    }
  }

  /**
   * Sanitizes text intended for YAML frontmatter description fields.
   * STRICT INVARIANT: ZERO '<' or '>' characters permitted.
   */
  static sanitizeDescription(text) {
    if (!text || typeof text !== 'string') return '';
    return text
      .replace(/<[^>]*>/g, '') // Strip XML/HTML tags
      .replace(/[<>]/g, '')    // Purge any remaining angle brackets
      .replace(/\s+/g, ' ')    // Normalize whitespace
      .trim();
  }

  /**
   * Escapes a string for a YAML double-quoted scalar.
   * Backslash and quote must be escaped or the frontmatter fails to parse.
   */
  static _yamlDoubleQuoted(value) {
    const escaped = String(value)
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\"')
      .replace(/\u0008/g, '\\b')
      .replace(/\f/g, '\\f')
      .replace(/\n/g, '\\n')
      .replace(/\r/g, '\\r')
      .replace(/\t/g, '\\t');
    return `"${escaped}"`;
  }

  /**
   * Formats YAML frontmatter with strict XML-free guarantee.
   */
  static formatFrontmatter(metadata = {}) {
    const lines = ['---'];
    if (metadata.name) {
      lines.push(`name: ${metadata.name}`);
    }
    if (metadata.description) {
      const cleanDesc = ClaudePluginCompiler.sanitizeDescription(metadata.description);
      lines.push(`description: ${ClaudePluginCompiler._yamlDoubleQuoted(cleanDesc)}`);
    }
    lines.push('---');
    return lines.join('\n') + '\n\n';
  }

  /**
   * Rewrites multi-host agent frontmatter into the subset Claude accepts:
   * name + sanitized description + model inherit. Foreign tool names and
   * host-specific keys (mainAgent, commandExecutionPolicy, ...) are dropped
   * so the Cowork sync validator accepts the bundle. Source files in
   * agents/ stay untouched for their native hosts.
   */
  static sanitizeAgentForClaude(content) {
    const text = String(content || '');
    const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
    if (!m) return text;
    const fm = m[1];
    const nameM = fm.match(/^name:\s*(.+)$/m);
    const descM = fm.match(/^description:\s*"((?:[^"\\]|\\.)*)"\s*$/m) || fm.match(/^description:\s*(.+)$/m);
    const name = nameM ? nameM[1].trim() : 'agent';
    const desc = descM ? descM[1].trim().replace(/\\"/g, '"') : '';
    const lines = ['---', 'name: ' + name];
    if (desc) lines.push('description: ' + ClaudePluginCompiler._yamlDoubleQuoted(ClaudePluginCompiler.sanitizeDescription(desc)));
    lines.push('model: inherit', '---', '');
    return lines.join('\n') + '\n' + text.slice(m[0].length);
  }

  /**
   * Generates the canonical .claude-plugin/plugin.json manifest.
   */
  generateManifest() {
    // Prefer the checked-in manifest so the bundle never drifts from the repo.
    try {
      const onDisk = path.join(this.workspaceDir, '.claude-plugin', 'plugin.json');
      if (fs.existsSync(onDisk)) {
        const parsed = JSON.parse(fs.readFileSync(onDisk, 'utf8'));
        if (parsed && parsed.name === 'jobhunt-crew') return parsed;
      }
    } catch (_) { /* fall through to generated manifest */ }
    const manifest = {
      name: 'jobhunt-crew',
      version: this.version,
      description: 'Deterministic multi-agent job search and honest CV tailoring platform with verified claims and append-only ledger.',
      icon: '.claude-plugin/icon.png',
      author: {
        name: 'JobHunt Crew Authors'
      },
      license: 'MIT',
      keywords: ['job-hunt', 'cv', 'claim-verification', 'mcp', 'agents']
    };
    return manifest;
  }

  /**
   * Generates rules/AGENTS.md (Plain markdown with NO frontmatter).
   */
  generateRules() {
    return fs.readFileSync(path.join(this.workspaceDir, 'rules', 'AGENTS.md'), 'utf8');
  }

  /** Reads skills/<key>/SKILL.md; null when it is absent or its frontmatter cannot be used. */
  _readDiskSkill(skillKey) {
    try {
      const skillPath = path.join(this.workspaceDir, 'skills', skillKey, 'SKILL.md');
      if (!fs.existsSync(skillPath)) return null;
      const raw = fs.readFileSync(skillPath, 'utf8');
      const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
      if (!fm) return null;
      const nameMatch = fm[1].match(/^name:\s*(.+)$/m);
      const descMatch = fm[1].match(/^description:\s*"?([^"\n]*)"?$/m);
      const body = raw.slice(fm[0].length);
      if (!nameMatch || !descMatch || body.trim().length === 0) return null;
      return { name: nameMatch[1].trim(), description: descMatch[1].trim(), content: body };
    } catch (_) {
      return null;
    }
  }

  /** Every folder in skills/ ships. One that cannot be read stops the build instead of going missing. */
  compileSkills() {
    const root = path.join(this.workspaceDir, 'skills');
    const names = fs.readdirSync(root, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort();
    return Object.fromEntries(names.map(name => {
      const skill = this._readDiskSkill(name);
      if (!skill) throw new Error(`skills/${name}/SKILL.md is missing, empty, or has a frontmatter the bundle cannot use`);
      return [name, skill];
    }));
  }

  /**
   * Packages the output directory into a zip archive using MiniZipBuilder.
   */
  packageZip(zipPath) {
    const targetZip = zipPath ? path.resolve(zipPath) : this.zipPath;
    const zipDir = path.dirname(targetZip);
    if (!fs.existsSync(zipDir)) {
      fs.mkdirSync(zipDir, { recursive: true });
    }

    const zip = new MiniZipBuilder();

    const addDirRecursive = (dir, baseDir) => {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        const relPath = path.relative(baseDir, fullPath).replace(/\\/g, '/');
        if (entry.isDirectory()) {
          addDirRecursive(fullPath, baseDir);
        } else if (entry.isFile()) {
          const content = fs.readFileSync(fullPath);
          zip.addFile(relPath, content);
        }
      }
    };

    addDirRecursive(this.outDir, this.outDir);
    const buffer = zip.build();
    fs.writeFileSync(targetZip, buffer);
    return targetZip;
  }

  /**
   * Points bundle docs (skills, agents, rules, README) at
   * cli/ instead of bin/ and drops package.json "bin" (no PATH executables).
   */
  static _rewriteBinPaths(outDir) {
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== 'lib' && entry.name !== BUNDLE_CLI_DIR) walk(full);
        } else if (entry.name.endsWith('.md')) {
          const text = fs.readFileSync(full, 'utf8');
          const next = text.replace(/\bbin\/crew/g, `${BUNDLE_CLI_DIR}/crew`);
          if (next !== text) fs.writeFileSync(full, next, 'utf8');
        }
      }
    };
    walk(outDir);
    const pkgPath = path.join(outDir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      delete pkg.bin; // no PATH executables in a claude.ai-hosted plugin; scripts run via `node`
      if (Array.isArray(pkg.files)) pkg.files = pkg.files.map(f => (f === 'bin' ? BUNDLE_CLI_DIR : f));
      fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8');
    }
  }

  /**
   * Copies a source directory tree into the bundle, skipping symlinks.
   */
  _copyDirRecursive(srcDir, destDir) {
    if (!fs.existsSync(srcDir)) return 0;
    let copied = 0;
    fs.mkdirSync(destDir, { recursive: true });
    for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
      const src = path.join(srcDir, entry.name);
      const dest = path.join(destDir, entry.name);
      if (entry.isDirectory()) copied += this._copyDirRecursive(src, dest);
      else if (entry.isFile()) { fs.copyFileSync(src, dest); copied++; }
    }
    return copied;
  }

  /**
   * Executes the complete compilation build.
   */
  async build() {
    if (this.clean && fs.existsSync(this.outDir)) {
      fs.rmSync(this.outDir, { recursive: true, force: true });
    }
    fs.mkdirSync(this.outDir, { recursive: true });

    // 1. Manifest
    const pluginDir = path.join(this.outDir, '.claude-plugin');
    fs.mkdirSync(pluginDir, { recursive: true });
    const manifest = this.generateManifest();
    fs.writeFileSync(path.join(pluginDir, 'plugin.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    const iconSrc = path.join(this.workspaceDir, '.claude-plugin', 'icon.png');
    if (fs.existsSync(iconSrc)) {
      fs.copyFileSync(iconSrc, path.join(pluginDir, 'icon.png'));
    }

    // 2. Rules
    const rulesDir = path.join(this.outDir, 'rules');
    fs.mkdirSync(rulesDir, { recursive: true });
    fs.writeFileSync(path.join(rulesDir, 'AGENTS.md'), this.generateRules(), 'utf8');

    // 3. Skills
    const skills = this.compileSkills();
    const skillsBaseDir = path.join(this.outDir, 'skills');
    fs.mkdirSync(skillsBaseDir, { recursive: true });

    for (const [skillKey, skillDef] of Object.entries(skills)) {
      const targetSkillDir = path.join(skillsBaseDir, skillKey);
      fs.mkdirSync(targetSkillDir, { recursive: true });

      const frontmatter = ClaudePluginCompiler.formatFrontmatter({
        name: skillDef.name,
        description: skillDef.description
      });
      const fullSkillContent = frontmatter + skillDef.content;
      fs.writeFileSync(path.join(targetSkillDir, 'SKILL.md'), fullSkillContent, 'utf8');
      // The pages a skill points to (boards.md, alerts.md) ship beside it.
      const from = path.join(this.workspaceDir, 'skills', skillKey);
      for (const name of fs.readdirSync(from)) if (name.endsWith('.md') && name !== 'SKILL.md') fs.copyFileSync(path.join(from, name), path.join(targetSkillDir, name));
    }

    // 4. Agents (frontmatter normalized for Claude; cross-host manifests
    //    are NOT copied: gemini-extension.json / mcp_config.json declare
    //    stdio MCP servers, which the Cowork sync validator rejects, and
    //    their hosts read them from the repository root instead)
    const agentsSrc = path.join(this.workspaceDir, 'agents');
    if (fs.existsSync(agentsSrc)) {
      const agentsOut = path.join(this.outDir, 'agents');
      fs.mkdirSync(agentsOut, { recursive: true });
      for (const entry of fs.readdirSync(agentsSrc)) {
        if (entry.endsWith('.md')) {
          const rawAgent = fs.readFileSync(path.join(agentsSrc, entry), 'utf8');
          fs.writeFileSync(path.join(agentsOut, entry), ClaudePluginCompiler.sanitizeAgentForClaude(rawAgent), 'utf8');
        }
      }
    }

    // 5. Engine runtime so a standalone bundle (zip upload, no repo clone) runs.
    //    claude.ai's validator rejects a top-level bin/ ("may not ship bin/
    //    executables"), so the entry scripts ship as cli/ in this bundle only.
    const dirMap = { bin: BUNDLE_CLI_DIR, lib: 'lib', templates: 'templates', assets: 'assets' };
    for (const [from, to] of Object.entries(dirMap)) {
      this._copyDirRecursive(path.join(this.workspaceDir, from), path.join(this.outDir, to));
    }
    for (const fileName of ['package.json', 'LICENSE', 'NOTICE', 'README.md']) {
      const src = path.join(this.workspaceDir, fileName);
      if (fs.existsSync(src)) fs.copyFileSync(src, path.join(this.outDir, fileName));
    }
    ClaudePluginCompiler._rewriteBinPaths(this.outDir);

    let writtenZipPath = null;
    if (this.zip) {
      writtenZipPath = this.packageZip(this.zipPath);
    }

    return {
      outDir: this.outDir,
      version: this.version,
      skillsCount: Object.keys(skills).length,
      manifestPath: path.join(pluginDir, 'plugin.json'),
      rulesPath: path.join(rulesDir, 'AGENTS.md'),
      zipPath: writtenZipPath
    };
  }
}

module.exports = { ClaudePluginCompiler };

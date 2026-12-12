#!/usr/bin/env node
/**
 * Generate data/compat.json — what each Bytebase release offers — from the
 * protobuf definitions at every release tag.
 *
 *   node scripts/gen-compat.mjs <bytebase-git-repo> [--from 3.20.0]
 *
 * The repo needs the release tags fetched (a blobless clone is enough:
 * `git fetch --depth 1 --filter=blob:none origin refs/tags/<t>:refs/tags/<t>`).
 *
 * Per RPC ("Service/Method") it records:
 *   in     version ranges where the RPC exists, e.g. ["3.20.0-3.21.1", "3.23.0-"]
 *   cls    Bytebase's agent classification (mcp_method_class) from the newest
 *          release that has one: READ | WRITE | EXCLUDED | FORBIDDEN
 *   perm   required permission
 *   req    request message name; fields of the newest version
 *   shape  { version: hash } — the request message's fingerprint, recorded each
 *          time it changes, so a changed request shape shows up in the diff
 *   moved  the new name, when the method disappears and the same method name
 *          appears on another service in the same release
 *   doc    first sentence of the RPC's comment
 *
 * Proto content is MIT-licensed in the Bytebase repository (outside its
 * enterprise directories); only derived metadata is stored.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const [repo, ...rest] = process.argv.slice(2);
if (!repo) {
  console.error('usage: gen-compat.mjs <bytebase-git-repo> [--from 3.20.0]');
  process.exit(2);
}
const from = rest[rest.indexOf('--from') + 1] && rest.includes('--from') ? rest[rest.indexOf('--from') + 1] : '3.20.0';
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 256 << 20 });

const cmp = (a, b) => {
  const [x, y] = [a.split('.').map(Number), b.split('.').map(Number)];
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
};
const tags = git('tag')
  .split('\n')
  .filter((t) => /^\d+\.\d+\.\d+$/.test(t) && cmp(t, from) >= 0)
  .sort(cmp);
if (!tags.length) throw new Error(`no release tags >= ${from} in ${repo}`);

/** Strip comments but keep the text of leading comments for docs. */
function parseProtoDir(tag) {
  const files = git('ls-tree', '--name-only', `${tag}:proto/v1/v1`).split('\n').filter((f) => f.endsWith('.proto'));
  const messages = new Map(); // name -> { body, fields }
  const rpcs = new Map(); // Service/Method -> { req, perm, cls, doc }
  for (const f of files) {
    const src = git('show', `${tag}:proto/v1/v1/${f}`);
    // messages (top level and nested, by simple name)
    const msgRe = /message\s+(\w+)\s*\{/g;
    let m;
    while ((m = msgRe.exec(src))) {
      let depth = 1;
      let i = msgRe.lastIndex;
      while (depth && i < src.length) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}') depth--;
        i++;
      }
      const body = src.slice(msgRe.lastIndex, i - 1);
      if (!messages.has(m[1])) messages.set(m[1], { body, fields: parseFields(body) });
    }
    // services
    const svcRe = /service\s+(\w+)\s*\{/g;
    let s;
    while ((s = svcRe.exec(src))) {
      const svc = s[1];
      let depth = 1;
      let i = svcRe.lastIndex;
      while (depth && i < src.length) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}') depth--;
        i++;
      }
      const body = src.slice(svcRe.lastIndex, i - 1);
      const rpcRe = /((?:[ \t]*\/\/[^\n]*\n)*)[ \t]*rpc\s+(\w+)\s*\(\s*(?:stream\s+)?([\w.]+)\s*\)\s*returns\s*\(\s*(?:stream\s+)?[\w.]+\s*\)\s*(\{|;)/g;
      let r;
      while ((r = rpcRe.exec(body))) {
        let opts = '';
        if (r[4] === '{') {
          let d = 1;
          let j = rpcRe.lastIndex;
          while (d && j < body.length) {
            if (body[j] === '{') d++;
            else if (body[j] === '}') d--;
            j++;
          }
          opts = body.slice(rpcRe.lastIndex, j - 1);
          rpcRe.lastIndex = j;
        }
        const doc = r[1]
          .split('\n')
          .map((l) => l.replace(/^\s*\/\/\s?/, '').trim())
          .filter(Boolean)
          .join(' ');
        rpcs.set(`${svc}/${r[2]}`, {
          req: r[3].replace(/^.*\./, ''),
          perm: /\(bytebase\.v1\.permission\)\s*=\s*"([^"]+)"/.exec(opts)?.[1],
          cls: /\(bytebase\.v1\.mcp_method_class\)\s*=\s*(\w+)/.exec(opts)?.[1],
          doc: (doc.match(/^.*?[.!?](\s|$)/)?.[0] ?? doc).trim().slice(0, 200),
        });
      }
    }
  }
  return { messages, rpcs };
}

/** Top-level fields of a message body (nested message/enum bodies skipped). */
function parseFields(body) {
  let flat = '';
  let depth = 0;
  for (const ch of body) {
    if (ch === '{') depth++;
    if (depth === 0) flat += ch;
    if (ch === '}') depth--;
  }
  const out = [];
  const lines = flat.split('\n');
  let comment = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (line.startsWith('//')) {
      comment.push(line.replace(/^\/\/\s?/, ''));
      continue;
    }
    const f = /^(repeated\s+|optional\s+)?(map<[^>]+>|[\w.]+)\s+(\w+)\s*=\s*\d+/.exec(line);
    if (f && !/^(message|enum|oneof|reserved|option)$/.test(f[2])) {
      const camel = f[3].replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase());
      out.push({
        name: camel,
        type: `${f[1]?.trim() === 'repeated' ? 'repeated ' : ''}${f[2].replace(/^.*\./, '')}`,
        required: /REQUIRED/.test(line),
        doc: comment.join(' ').replace(/\s+/g, ' ').slice(0, 160) || undefined,
      });
    }
    if (line && !line.startsWith('//')) comment = [];
  }
  return out;
}

const hash = (s) => createHash('sha256').update(s.replace(/\/\/[^\n]*/g, '').replace(/\s+/g, ' ')).digest('hex').slice(0, 10);

const perTag = tags.map((t) => {
  process.stderr.write(`parsing ${t}\n`);
  return parseProtoDir(t);
});

const all = new Set(perTag.flatMap((p) => [...p.rpcs.keys()]));
const rpcs = {};
for (const name of [...all].sort()) {
  const present = perTag.map((p) => p.rpcs.has(name));
  const ranges = [];
  let start = -1;
  present.forEach((on, i) => {
    if (on && start < 0) start = i;
    if ((!on || i === present.length - 1) && start >= 0) {
      const end = on ? i : i - 1;
      ranges.push(end === present.length - 1 ? `${tags[start]}-` : `${tags[start]}-${tags[end]}`);
      start = -1;
    }
  });
  const lastIdx = present.lastIndexOf(true);
  const latest = perTag[lastIdx].rpcs.get(name);
  const cls = [...perTag].reverse().map((p) => p.rpcs.get(name)?.cls).find(Boolean);
  const shape = {};
  let prev;
  perTag.forEach((p, i) => {
    const info = p.rpcs.get(name);
    if (!info) return;
    const h = hash(p.messages.get(info.req)?.body ?? '');
    if (h !== prev) shape[tags[i]] = h;
    prev = h;
  });
  rpcs[name] = {
    in: ranges,
    ...(cls ? { cls } : {}),
    ...(latest.perm ? { perm: latest.perm } : {}),
    req: latest.req,
    fields: perTag[lastIdx].messages.get(latest.req)?.fields ?? [],
    shape,
    ...(latest.doc ? { doc: latest.doc } : {}),
  };
}

// Moves: a method that disappears while the same method name appears on another
// service in the same release.
for (const [name, info] of Object.entries(rpcs)) {
  const last = info.in.at(-1);
  if (!last || last.endsWith('-')) continue;
  const endTag = last.split('-')[1];
  const next = tags[tags.indexOf(endTag) + 1];
  const method = name.split('/')[1];
  const target = Object.keys(rpcs).find(
    (n) => n !== name && n.endsWith(`/${method}`) && rpcs[n].in.some((r) => r.startsWith(`${next}-`)),
  );
  if (target) info.moved = target;
}

// RPCs that only existed before Bytebase classified its API (3.22): classified
// by analogy with their successors. Worksheets became saved queries in 3.22.
const CLASS_BY_ANALOGY = {
  'WorksheetService/GetWorksheet': 'READ', // ~ SavedQueryService/GetSavedQuery
  'WorksheetService/SearchWorksheets': 'READ', // ~ SearchSavedQueries
  'WorksheetService/ListWorksheets': 'READ',
  'WorksheetService/CreateWorksheet': 'WRITE', // ~ CreateSavedQuery
  'WorksheetService/UpdateWorksheet': 'WRITE',
  'WorksheetService/DeleteWorksheet': 'WRITE',
  'WorksheetService/UpdateWorksheetOrganizer': 'WRITE', // ~ UpdateSavedQueryStar
  'WorksheetService/BatchUpdateWorksheetOrganizer': 'WRITE',
  'ActuatorService/DeleteCache': 'EXCLUDED', // workspace operations
  'ActuatorService/SetupSample': 'EXCLUDED', // ~ InstanceService/PrepareSampleProjectInstance
  'SQLService/AICompletion': 'EXCLUDED', // ~ AIService/Chat
};
for (const [name, cls] of Object.entries(CLASS_BY_ANALOGY)) {
  if (rpcs[name] && !rpcs[name].cls) rpcs[name].cls = cls;
}

// A moved RPC is the same operation under its new name: it takes that name's
// classification (older releases carry no mcp_method_class at all).
for (const info of Object.values(rpcs)) {
  if (!info.cls && info.moved && rpcs[info.moved]?.cls) info.cls = rpcs[info.moved].cls;
}

const out = {
  $comment: 'Generated by scripts/gen-compat.mjs from Bytebase proto/v1 at each release tag. Do not edit.',
  versions: tags,
  rpcs,
};
mkdirSync(join(root, 'data'), { recursive: true });
writeFileSync(join(root, 'data', 'compat.json'), `${JSON.stringify(out)}\n`);
const counts = Object.values(rpcs).reduce((a, r) => ((a[r.cls ?? 'UNCLASSIFIED'] = (a[r.cls ?? 'UNCLASSIFIED'] ?? 0) + 1), a), {});
console.log(`data/compat.json: ${Object.keys(rpcs).length} RPCs over ${tags.length} releases (${tags[0]}..${tags.at(-1)})`, counts);
console.log('moves:', Object.entries(rpcs).filter(([, r]) => r.moved).map(([n, r]) => `${n} -> ${r.moved}`).join(', ') || 'none');

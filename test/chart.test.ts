// Chart tests (02-07, AC-1..AC-7). They render charts/stralforsmcp with `helm template` and assert the invariants.
// All fixture values are throwaway placeholders; no credentials of any kind are used.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseAllDocuments, parse } from 'yaml';

const ROOT = resolve(import.meta.dirname, '..');
const CHART = join(ROOT, 'charts', 'stralforsmcp');
const HELM = process.env.HELM_BIN ?? (spawnSync('helm', ['version']).status === 0 ? 'helm' : '/opt/homebrew/bin/helm');
const helmOk = spawnSync(HELM, ['version']).status === 0;

type Obj = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const tmp = mkdtempSync(join(tmpdir(), 'chart-test-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
let seq = 0;

const baseValues = (): Obj => ({
  image: { tag: '0.0.0-example' },
  profiles: [{ id: 'test-a', country: 'XX', secretName: 'example-profile-a' }],
  tokenList: { secretName: 'example-token-list' },
  ingress: { internal: { enabled: true, className: 'example', hosts: [{ host: 'mcp.example.invalid', paths: [{ path: '/', pathType: 'Prefix' }] }] } },
});

const valuesFile = (v: Obj) => {
  const f = join(tmp, `values-${seq++}.json`); // JSON is valid YAML for helm -f
  writeFileSync(f, JSON.stringify(v));
  return f;
};

const render = (v: Obj): Obj[] => {
  const out = execFileSync(HELM, ['template', 'rel', CHART, '-f', valuesFile(v)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  return parseAllDocuments(out).map((d) => d.toJS() as Obj).filter((d) => d && d.kind);
};

const helmError = (v: Obj): string => {
  const r = spawnSync(HELM, ['template', 'rel', CHART, '-f', valuesFile(v)], { encoding: 'utf8' });
  // a missing chart must not count as the expected validation failure
  if (r.status === 0) return '';
  return `${r.stderr}${r.stdout}`;
};

const kind = (docs: Obj[], k: string) => docs.filter((d) => d.kind === k);
const deployment = (docs: Obj[]) => kind(docs, 'Deployment')[0];
const podSpec = (docs: Obj[]) => deployment(docs).spec.template.spec;
const container = (docs: Obj[]) => podSpec(docs).containers[0];
const envMap = (docs: Obj[]): Record<string, Obj> => Object.fromEntries((container(docs).env ?? []).map((e: Obj) => [e.name, e]));
const envVal = (docs: Obj[], name: string) => envMap(docs)[name]?.value;

const full = (): Obj => ({
  image: { repository: 'registry.example.invalid/stralforsmcp', tag: '0.0.0-example', pullPolicy: 'IfNotPresent', digest: 'sha256:' + 'a'.repeat(64) },
  stralfors: { env: 'test', allowWrite: true, prodValidateEnabled: true, certReloadS: 30 },
  profiles: [
    { id: 'test-a', country: 'XX', secretName: 'example-profile-a', passphrase: true },
    { id: 'test-b', country: 'YY', secretName: 'example-profile-b', passphrase: false },
  ],
  tokenList: { secretName: 'example-token-list', key: 'token-list.json' },
  extraHostnames: ['extra.example.invalid'],
  origins: ['origin.example.invalid'],
  otlp: { endpoint: 'https://otel.example.invalid', headersSecret: { name: 'example-otlp', key: 'headers' } },
  replicas: 2,
  drainMs: 20000,
  terminationGracePeriodSeconds: 45,
  ingress: {
    internal: { enabled: true, className: 'example-internal', hosts: [{ host: 'int.example.invalid', paths: [{ path: '/', pathType: 'Prefix' }] }], tls: [{ secretName: 'example-tls', hosts: ['int.example.invalid'] }] },
    public: { enabled: true, className: 'example-public', hosts: [{ host: 'pub.example.invalid', paths: [{ path: '/', pathType: 'Prefix' }] }] },
  },
  networkPolicy: { enabled: true, prometheusNamespace: 'monitoring', ingressControllerNamespace: 'ingress' },
  serviceAccount: { annotations: { 'example.invalid/role': 'placeholder' } },
});

// ---- server-side variable names, derived from src/ and the README tables ----
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') && !p.endsWith('.test.ts') ? [p] : [];
  });
const srcText = walk(join(ROOT, 'src')).map((f) => readFileSync(f, 'utf8')).join('\n');
const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
const NAME = /\b(?:STRALFORS|MCP|OTEL)_[A-Z0-9_]+\b/g;
const profileSuffix = /\$\{P\}(_[A-Z0-9_]+)|STRALFORS_PROFILE_<ID>(_[A-Z0-9_]+)/g;
// constants in src that match the naming pattern but are not environment variables
const NOT_ENV = new Set(['STRALFORS_ERROR_KINDS']);
const serverNames = new Set<string>((srcText.match(NAME) ?? []).filter((n) => !n.startsWith('STRALFORS_PROFILE_') && !NOT_ENV.has(n)));
const profileSuffixes = new Set<string>([...(srcText + readme).matchAll(profileSuffix)].map((m) => (m[1] ?? m[2])!));
for (const m of (srcText + readme).matchAll(/STRALFORS_PROFILE_<ID>(_[A-Z0-9_]+)/g)) profileSuffixes.add(m[1]!);
const requiredServer = new Set<string>(
  [...readme.matchAll(/^\| `([A-Z_]+)` \| yes \|/gm)].map((m) => m[1]!),
);
const requiredProfileSuffixes = [...readme.matchAll(/^\| `STRALFORS_PROFILE_<ID>(_[A-Z0-9_]+)` \| yes \|/gm)].map((m) => m[1]!);
const profilePrefix = (id: string) => `STRALFORS_PROFILE_${id.toUpperCase().replaceAll('-', '_')}`;

// A missing helm binary fails in CI and skips visibly elsewhere.
if (!helmOk && process.env.CI) {
  describe('chart', () => { it('helm is installed (required in CI)', () => { throw new Error('helm binary not found'); }); });
}
describe.skipIf(!helmOk)(helmOk ? 'chart' : 'chart (SKIPPED: helm binary not found; required when CI is set)', () => {
  beforeAll(() => {
    // fixture sanity: the scanner found the server contract, so AC-7 cannot pass vacuously
    expect(serverNames.has('MCP_TOKEN_LIST_FILE')).toBe(true);
    expect(requiredServer.size).toBeGreaterThan(0);
    expect(requiredProfileSuffixes).toContain('_CERT_FILE');
  });

  describe('AC-1 minimal render', () => {
    it('renders Deployment, Service, ServiceAccount and Ingress', () => {
      const docs = render(baseValues());
      for (const k of ['Deployment', 'Service', 'ServiceAccount', 'Ingress']) expect(kind(docs, k).length, k).toBeGreaterThan(0);
    });
    it('passes helm lint --strict', () => {
      const r = spawnSync(HELM, ['lint', '--strict', CHART, '-f', valuesFile(baseValues())], { encoding: 'utf8' });
      expect(r.status, r.stdout + r.stderr).toBe(0);
    });
    it('sets the server and per-profile variables', () => {
      const docs = render(baseValues());
      expect(envVal(docs, 'STRALFORS_ENV')).toBe('test');
      expect(envVal(docs, 'STRALFORS_PROFILES')).toBe('test-a');
      expect(envVal(docs, 'MCP_TOKEN_LIST_FILE')).toBe('/run/creds/token-list/token-list.json');
      expect(envVal(docs, 'MCP_HOSTNAMES')).toBe('mcp.example.invalid');
      const P = profilePrefix('test-a');
      expect(envVal(docs, `${P}_COUNTRY`)).toBe('XX');
      expect(envVal(docs, `${P}_CLIENT_ID_FILE`)).toBe('/run/creds/test-a/client-id');
      expect(envVal(docs, `${P}_CLIENT_SECRET_FILE`)).toBe('/run/creds/test-a/client-secret');
      expect(envVal(docs, `${P}_CERT_FILE`)).toBe('/run/creds/test-a/client.pem');
      expect(envVal(docs, `${P}_KEY_FILE`)).toBe('/run/creds/test-a/client.key');
    });
    it('emits the key passphrase file only when passphrase is true', () => {
      const P = profilePrefix('test-a');
      expect(envMap(render(baseValues()))[`${P}_KEY_PASSPHRASE_FILE`]).toBeUndefined();
      const v = baseValues();
      v.profiles[0].passphrase = true;
      expect(envVal(render(v), `${P}_KEY_PASSPHRASE_FILE`)).toBe('/run/creds/test-a/key-passphrase');
    });
    it('joins several profiles into STRALFORS_PROFILES', () => {
      expect(envVal(render(full()), 'STRALFORS_PROFILES')).toBe('test-a,test-b');
    });
  });

  describe('AC-2 no secret material', () => {
    it('renders no Secret object, with every option enabled', () => {
      expect(kind(render(baseValues()), 'Secret')).toEqual([]);
      expect(kind(render(full()), 'Secret')).toEqual([]);
    });
    it('values.yaml holds no credential-shaped value', () => {
      const text = readFileSync(join(CHART, 'values.yaml'), 'utf8');
      expect(text).not.toMatch(/-----BEGIN/);
      const leaves: string[] = [];
      const collect = (x: unknown): void => {
        if (typeof x === 'string') leaves.push(x);
        else if (Array.isArray(x)) x.forEach(collect);
        else if (x && typeof x === 'object') Object.values(x).forEach(collect);
      };
      collect(parse(text));
      expect(leaves.filter((s) => /^[A-Za-z0-9+_=-]{32,}$/.test(s))).toEqual([]);
    });
    it('every *_FILE variable points into a readOnly Secret mount without subPath', () => {
      const docs = render(full());
      const files = Object.values(envMap(docs)).filter((e) => e.name.endsWith('_FILE'));
      expect(files.length).toBeGreaterThan(5);
      const mounts: Obj[] = container(docs).volumeMounts;
      for (const e of files) {
        expect(e.valueFrom, e.name).toBeUndefined();
        const m = mounts.find((x) => (e.value as string).startsWith(`${x.mountPath}/`));
        expect(m, e.name).toBeDefined();
        expect(m!.readOnly, e.name).toBe(true);
        expect(m!.subPath, e.name).toBeUndefined();
        expect(m!.subPathExpr, e.name).toBeUndefined();
      }
    });
    it('mounts each Secret at /run/creds/<id> with defaultMode 288 (0440)', () => {
      const docs = render(full());
      const vols: Obj[] = podSpec(docs).volumes;
      const mounts: Obj[] = container(docs).volumeMounts;
      const want: Record<string, string> = { '/run/creds/test-a': 'example-profile-a', '/run/creds/test-b': 'example-profile-b', '/run/creds/token-list': 'example-token-list' };
      for (const [path, secret] of Object.entries(want)) {
        const m = mounts.find((x) => x.mountPath === path);
        expect(m, path).toBeDefined();
        const vol = vols.find((x) => x.name === m!.name);
        expect(vol?.secret?.secretName, path).toBe(secret);
        expect(vol?.secret?.defaultMode, path).toBe(288);
      }
    });
    it('never uses subPath or immutable anywhere in the rendered chart', () => {
      const text = JSON.stringify(render(full()));
      expect(text).not.toMatch(/subPath/);
      expect(text).not.toMatch(/immutable/);
    });
    it('agreement ids come from an optional secretKeyRef, never a literal', () => {
      const docs = render(baseValues());
      const e = envMap(docs)[`${profilePrefix('test-a')}_ACTION_IDS`];
      expect(e).toBeDefined();
      expect(e.value).toBeUndefined();
      expect(e.valueFrom.secretKeyRef).toEqual({ name: 'example-profile-a', key: 'action-ids', optional: true });
    });
    it('OTLP headers come from a secretKeyRef, never a literal', () => {
      const e = envMap(render(full())).OTEL_EXPORTER_OTLP_HEADERS;
      expect(e).toBeDefined();
      expect(e.value).toBeUndefined();
      expect(e.valueFrom.secretKeyRef).toMatchObject({ name: 'example-otlp', key: 'headers' });
      expect(envVal(render(full()), 'OTEL_EXPORTER_OTLP_ENDPOINT')).toBe('https://otel.example.invalid');
    });
    it('emits no OTLP variables when otlp is not configured', () => {
      const names = Object.keys(envMap(render(baseValues())));
      expect(names.filter((n) => n.startsWith('OTEL_'))).toEqual([]);
    });
  });

  describe('AC-3 hardened pod', () => {
    const sec = (docs: Obj[]) => ({ ...podSpec(docs).securityContext, ...container(docs).securityContext });
    it('runs non-root as 65532 with a hardened container', () => {
      const docs = render(baseValues());
      const pod = podSpec(docs).securityContext;
      expect(pod).toMatchObject({ runAsUser: 65532, runAsGroup: 65532, fsGroup: 65532 });
      const s = sec(docs);
      expect(s.runAsNonRoot).toBe(true);
      expect(s.seccompProfile).toEqual({ type: 'RuntimeDefault' });
      const c = container(docs).securityContext;
      expect(c.readOnlyRootFilesystem).toBe(true);
      expect(c.allowPrivilegeEscalation).toBe(false);
      expect(c.capabilities).toEqual({ drop: ['ALL'] });
    });
    it('does not mount the service account token', () => {
      const docs = render(baseValues());
      expect(podSpec(docs).automountServiceAccountToken).toBe(false);
      expect(kind(docs, 'ServiceAccount')[0].automountServiceAccountToken).toBe(false);
    });
    it('sets resources, probes and a grace period above MCP_DRAIN_MS by default', () => {
      const docs = render(baseValues());
      const c = container(docs);
      for (const side of ['requests', 'limits']) for (const r of ['cpu', 'memory']) expect(c.resources?.[side]?.[r], `${side}.${r}`).toBeTruthy();
      expect(c.livenessProbe.httpGet.path).toBe('/healthz');
      expect(c.readinessProbe.httpGet.path).toBe('/readyz');
      // AEGIS F-07-101: the default drain outlasts one send_invoice (token fetch <= 10 s + vendor request 30 s), so a rollout does not cut it
      expect(Number(envVal(docs, 'MCP_DRAIN_MS'))).toBeGreaterThan(10_000 + 30_000);
      expect(envVal(docs, 'MCP_DRAIN_MS')).toBe('45000');
      expect(podSpec(docs).terminationGracePeriodSeconds).toBe(60);
    });
    it('honours drainMs and terminationGracePeriodSeconds overrides', () => {
      const docs = render(full());
      expect(envVal(docs, 'MCP_DRAIN_MS')).toBe('20000');
      expect(podSpec(docs).terminationGracePeriodSeconds).toBe(45);
    });
    it('declares only Secret volumes by default (no writable volume)', () => {
      const vols: Obj[] = podSpec(render(baseValues())).volumes;
      expect(vols.length).toBeGreaterThan(0);
      for (const v of vols) expect(Object.keys(v).filter((k) => k !== 'name')).toEqual(['secret']);
    });
    it('exposes the mcp and metrics container ports', () => {
      const ports = container(render(baseValues())).ports.map((p: Obj) => p.containerPort);
      expect(ports).toEqual(expect.arrayContaining([3000, 9464]));
    });
    it('applies the image reference, with the digest when given', () => {
      expect(container(render(baseValues())).image).toMatch(/:0\.0\.0-example$/);
      expect(container(render(full())).image).toBe(`registry.example.invalid/stralforsmcp@sha256:${'a'.repeat(64)}`);
    });
  });

  describe('AC-4 prod guards', () => {
    it('refuses prod with allowWrite', () => {
      const v = baseValues();
      v.stralfors = { env: 'prod', allowWrite: true };
      expect(helmError(v)).toContain('allowWrite is never allowed with env=prod');
    });
    it('refuses prod with a public ingress', () => {
      const v = baseValues();
      v.stralfors = { env: 'prod' };
      v.ingress.public = { enabled: true, className: 'example', hosts: [{ host: 'pub.example.invalid', paths: [{ path: '/', pathType: 'Prefix' }] }] };
      expect(helmError(v)).toContain('public ingress is not allowed with env=prod');
    });
    it('renders prod with an internal ingress and no write', () => {
      const v = baseValues();
      v.stralfors = { env: 'prod' };
      const docs = render(v);
      expect(envVal(docs, 'STRALFORS_ENV')).toBe('prod');
      expect(envVal(docs, 'STRALFORS_ALLOW_WRITE')).not.toBe('true');
    });
    it('renders test with allowWrite and sets STRALFORS_ALLOW_WRITE=true', () => {
      const v = baseValues();
      v.stralfors = { env: 'test', allowWrite: true };
      expect(envVal(render(v), 'STRALFORS_ALLOW_WRITE')).toBe('true');
    });
    it('emits STRALFORS_PROD_VALIDATE_ENABLED only when explicitly set', () => {
      expect(envMap(render(baseValues())).STRALFORS_PROD_VALIDATE_ENABLED).toBeUndefined();
      const t = baseValues();
      t.stralfors = { env: 'test', prodValidateEnabled: true };
      expect(envVal(render(t), 'STRALFORS_PROD_VALIDATE_ENABLED')).toBe('true');
      const f = baseValues();
      f.stralfors = { env: 'test', prodValidateEnabled: false };
      expect(envVal(render(f), 'STRALFORS_PROD_VALIDATE_ENABLED')).toBe('false');
    });
  });

  describe('AC-5 networking', () => {
    const mcpSvc = (docs: Obj[]) => kind(docs, 'Service').find((s) => !s.metadata.name.endsWith('-metrics'))!;
    const metricsSvc = (docs: Obj[]) => kind(docs, 'Service').find((s) => s.metadata.name.endsWith('-metrics'))!;
    it('every Ingress backend targets the mcp port 3000 only', () => {
      const docs = render(full());
      const svc = mcpSvc(docs);
      const ing = kind(docs, 'Ingress');
      expect(ing.length).toBe(2);
      for (const i of ing) {
        const backends = i.spec.rules.flatMap((r: Obj) => r.http.paths.map((p: Obj) => p.backend.service));
        expect(backends.length).toBeGreaterThan(0);
        for (const b of backends) {
          expect(b.name).toBe(svc.metadata.name);
          const port = b.port.number ?? svc.spec.ports.find((p: Obj) => p.name === b.port.name)?.port;
          expect(port).toBe(3000);
        }
      }
    });
    it('MCP_HOSTNAMES is the union of ingress hosts and extraHostnames', () => {
      const hosts = (envVal(render(full()), 'MCP_HOSTNAMES') as string).split(',').sort();
      expect(hosts).toEqual(['extra.example.invalid', 'int.example.invalid', 'pub.example.invalid']);
    });
    it('MCP_ORIGINS is emitted only when origins is set', () => {
      expect(envMap(render(baseValues())).MCP_ORIGINS).toBeUndefined();
      expect(envVal(render(full()), 'MCP_ORIGINS')).toBe('origin.example.invalid');
    });
    it('extraHostnames alone satisfy the hostname requirement without an ingress', () => {
      const v = baseValues();
      v.ingress = {};
      v.extraHostnames = ['only.example.invalid'];
      const docs = render(v);
      expect(kind(docs, 'Ingress')).toEqual([]);
      expect(envVal(docs, 'MCP_HOSTNAMES')).toBe('only.example.invalid');
    });
    it('fails when no hostname is configured', () => {
      const v = baseValues();
      v.ingress = {};
      expect(helmError(v)).toContain('at least one hostname');
    });
    it('exposes metrics only through a separate ClusterIP Service', () => {
      const docs = render(baseValues());
      const m = metricsSvc(docs);
      expect(m).toBeDefined();
      expect([undefined, 'ClusterIP']).toContain(m.spec.type);
      expect(m.spec.ports.map((p: Obj) => p.port)).toEqual([9464]);
      const s = mcpSvc(docs);
      expect(s.spec.ports.map((p: Obj) => p.port)).toEqual([3000]);
      expect([undefined, 'ClusterIP']).toContain(s.spec.type);
      expect(m.metadata.name).toBe(`${s.metadata.name}-metrics`);
    });
    it('renders a NetworkPolicy by default and none when disabled', () => {
      expect(kind(render(baseValues()), 'NetworkPolicy').length).toBe(1);
      const v = baseValues();
      v.networkPolicy = { enabled: false };
      expect(kind(render(v), 'NetworkPolicy')).toEqual([]);
    });
    it('limits 9464 to the Prometheus namespace and 3000 to the ingress controller namespace', () => {
      const [np] = kind(render(full()), 'NetworkPolicy');
      expect(np).toBeDefined();
      expect(np.spec.policyTypes).toContain('Ingress');
      const nsOf = (rule: Obj): string[] => (rule.from ?? []).map((f: Obj) => f.namespaceSelector?.matchLabels?.['kubernetes.io/metadata.name']);
      const rules: Obj[] = np.spec.ingress;
      for (const r of rules) {
        expect(r.ports?.length, 'rule without ports opens every port').toBeGreaterThan(0);
        expect(r.from?.length, 'rule without from opens every source').toBeGreaterThan(0);
      }
      const metrics = rules.filter((r) => r.ports.some((p: Obj) => p.port === 9464));
      expect(metrics.length).toBeGreaterThan(0);
      for (const r of metrics) expect(nsOf(r)).toEqual(['monitoring']);
      const mcp = rules.filter((r) => r.ports.some((p: Obj) => p.port === 3000));
      expect(mcp.length).toBeGreaterThan(0);
      for (const r of mcp) expect(nsOf(r)).toEqual(['ingress']);
    });
  });

  describe('AC-6 bad values fail early', () => {
    it('names image.tag when it is missing', () => {
      const v = baseValues();
      delete v.image.tag;
      const e = helmError(v);
      expect(e).toMatch(/image/);
      expect(e).toMatch(/tag/);
    });
    it('names secretName when a profile lacks it', () => {
      const v = baseValues();
      delete v.profiles[0].secretName;
      const e = helmError(v);
      expect(e).toMatch(/profiles/);
      expect(e).toMatch(/secretName/);
    });
    it('names env when it is unknown', () => {
      const v = baseValues();
      v.stralfors = { env: 'staging' };
      expect(helmError(v)).toMatch(/env/);
    });
    it('names replicas when below 1', () => {
      const v = baseValues();
      v.replicas = 0;
      expect(helmError(v)).toMatch(/replicas/);
    });
    it('names the profile id when it is invalid', () => {
      for (const id of ['Bad_ID!', '-lead', 'has space']) {
        const v = baseValues();
        v.profiles[0].id = id;
        const e = helmError(v);
        expect(e, id).toMatch(/profiles/);
        expect(e, id).toMatch(/\bid\b/);
      }
    });
    it('names tokenList.secretName when missing', () => {
      const v = baseValues();
      delete v.tokenList.secretName;
      expect(helmError(v)).toMatch(/secretName/);
    });
  });

  describe('review fixes', () => {
    it('keeps every resource name within 63 chars for a 50-char release name', () => {
      const r = 'r'.repeat(50);
      const v = full();
      v.networkPolicy.enabled = true;
      const out = execFileSync(HELM, ['template', r, CHART, '-f', valuesFile(v)], { encoding: 'utf8' });
      const names = parseAllDocuments(out).map((d) => d.toJS() as Obj).filter((d) => d?.kind).map((d) => d.metadata.name as string);
      expect(names.length).toBeGreaterThan(5);
      for (const n of names) expect(n.length, n).toBeLessThanOrEqual(63);
    });
    it('ignores empty hostnames when checking for at least one', () => {
      const v = baseValues();
      v.ingress = {};
      v.extraHostnames = [''];
      expect(helmError(v)).toContain('at least one hostname');
    });
    it('rejects profile id token-list', () => {
      const v = baseValues();
      v.profiles[0].id = 'token-list';
      const e = helmError(v);
      expect(e).toMatch(/profiles/);
      expect(e).toMatch(/\bid\b/);
    });
    it('rejects unknown networkPolicy keys', () => {
      const v = baseValues();
      v.networkPolicy = { enabld: true };
      expect(helmError(v)).toMatch(/enabld/);
    });
  });

  describe('05-02b shutdown budget, probes, heap', () => {
    const grace = (g: number, extra: Obj = {}) => ({ ...baseValues(), terminationGracePeriodSeconds: g, drainMs: 10000, readyDelayMs: 5000, ...extra });
    it('sets MCP_READY_DELAY_MS, default 5000', () => {
      expect(envVal(render(baseValues()), 'MCP_READY_DELAY_MS')).toBe('5000');
      expect(envVal(render({ ...baseValues(), readyDelayMs: 0 }), 'MCP_READY_DELAY_MS')).toBe('0');
    });
    it('requires grace * 1000 > readyDelayMs + drainMs + 8000', () => {
      for (const g of [23, 0]) {
        const e = helmError(grace(g));
        expect(e, `grace ${g}`).toContain('terminationGracePeriodSeconds');
        expect(e).toContain('readyDelayMs');
        expect(e).toContain('drainMs');
      }
      expect(helmError(grace(24))).toBe('');
      expect(helmError(baseValues())).toBe('');
    });
    it('emits no lifecycle hook', () => {
      expect(container(render(baseValues())).lifecycle).toBeUndefined();
    });
    it('has liveness, readiness and startup probes with explicit timings', () => {
      const c = container(render(baseValues()));
      expect(c.startupProbe.httpGet.path).toBe('/healthz');
      expect(c.livenessProbe.httpGet.path).toBe('/healthz');
      expect(c.readinessProbe.httpGet.path).toBe('/readyz');
      expect(c.startupProbe).toMatchObject({ periodSeconds: 2, timeoutSeconds: 2, failureThreshold: 30 });
      expect(c.livenessProbe).toMatchObject({ periodSeconds: 10, timeoutSeconds: 2, failureThreshold: 3 });
      expect(c.readinessProbe).toMatchObject({ periodSeconds: 5, timeoutSeconds: 2, failureThreshold: 2 });
    });
    it('bounds the heap by heapMaxMb, default 192', () => {
      expect(envVal(render(baseValues()), 'NODE_OPTIONS')).toBe('--max-old-space-size=192');
      expect(envVal(render({ ...baseValues(), heapMaxMb: 300 }), 'NODE_OPTIONS')).toBe('--max-old-space-size=300');
    });
  });

  describe('05-02b config surface', () => {
    it('emits logLevel and rate only when set', () => {
      const none = envMap(render(baseValues()));
      for (const n of ['MCP_LOG_LEVEL', 'MCP_RATE_PER_MINUTE', 'MCP_RATE_BURST', 'KNOWLEDGE_DIRS']) expect(none[n], n).toBeUndefined();
      const docs = render({ ...baseValues(), logLevel: 'debug', rate: { perMinute: 60, burst: 10 } });
      expect(envVal(docs, 'MCP_LOG_LEVEL')).toBe('debug');
      expect(envVal(docs, 'MCP_RATE_PER_MINUTE')).toBe('60');
      expect(envVal(docs, 'MCP_RATE_BURST')).toBe('10');
    });
    it('renders with rate null and with only one limit set', () => {
      const none = envMap(render({ ...baseValues(), rate: null }));
      expect(none.MCP_RATE_PER_MINUTE).toBeUndefined();
      expect(none.MCP_RATE_BURST).toBeUndefined();
      const one = envMap(render({ ...baseValues(), rate: { burst: 5 } }));
      expect(one.MCP_RATE_BURST.value).toBe('5');
      expect(one.MCP_RATE_PER_MINUTE).toBeUndefined();
    });
    it('rejects a non-string extraEnv value naming the key', () => {
      expect(helmError({ ...baseValues(), extraEnv: [{ name: 'MCP_RULES_CACHE_S', value: 65536 }] })).toMatch(/extraEnv/);
    });
    it('rejects a scalar extraEnv valueFrom naming the key', () => {
      expect(helmError({ ...baseValues(), extraEnv: [{ name: 'MCP_RULES_CACHE_S', valueFrom: 'example-config' }] })).toMatch(/extraEnv/);
    });
    it('rejects an extraEnv entry with both value and valueFrom naming the key', () => {
      const e = helmError({ ...baseValues(), extraEnv: [{ name: 'MCP_RULES_CACHE_S', value: '1', valueFrom: { configMapKeyRef: { name: 'example-cm', key: 'k' } } }] });
      expect(e).toMatch(/extraEnv/);
    });
    it('appends extraEnv in value and valueFrom form', () => {
      const docs = render({
        ...baseValues(),
        extraEnv: [{ name: 'MCP_TOOL_OUTPUT_MAX_BYTES', value: '65536' }, { name: 'MCP_RULES_CACHE_S', valueFrom: { configMapKeyRef: { name: 'example-cm', key: 'k' } } }],
      });
      expect(envVal(docs, 'MCP_TOOL_OUTPUT_MAX_BYTES')).toBe('65536');
      expect(envMap(docs).MCP_RULES_CACHE_S.valueFrom.configMapKeyRef.name).toBe('example-cm');
    });
    it('rejects an extraEnv name the chart already sets, naming it', () => {
      for (const name of ['NODE_OPTIONS', 'MCP_LOG_LEVEL', 'MCP_HOSTNAMES', 'MCP_PORT', 'MCP_LISTEN_HOST', 'MCP_METRICS_PORT', 'MCP_METRICS_HOST', 'KNOWLEDGE_DIRS', 'KNOWLEDGE_PUBLIC_DIR', 'OTEL_EXPORTER_OTLP_TRACES_HEADERS', 'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT', 'STRALFORS_ENV', 'STRALFORS_PROFILE_TEST_A_CERT_FILE']) {
        const e = helmError({ ...baseValues(), extraEnv: [{ name, value: 'x' }] });
        expect(e, name).toContain(name);
      }
    });
    it('appends extraVolumes and extraVolumeMounts next to the Secret volumes', () => {
      const docs = render({
        ...baseValues(),
        extraVolumes: [{ name: 'scratch', emptyDir: {} }],
        extraVolumeMounts: [{ name: 'scratch', mountPath: '/tmp/scratch' }],
      });
      expect(podSpec(docs).volumes.map((v: Obj) => v.name)).toEqual(expect.arrayContaining(['creds-test-a', 'token-list', 'scratch']));
      expect(container(docs).volumeMounts.map((m: Obj) => m.name)).toContain('scratch');
    });
    it('rejects an extra mount under /run/creds', () => {
      const e = helmError({ ...baseValues(), extraVolumes: [{ name: 'x', emptyDir: {} }], extraVolumeMounts: [{ name: 'x', mountPath: '/run/creds/test-a' }] });
      expect(e).toContain('/run/creds');
    });
    it('rejects an extra volume or mount named like a chart volume', () => {
      for (const name of ['token-list', 'creds-test-a']) {
        expect(helmError({ ...baseValues(), extraVolumes: [{ name, emptyDir: {} }] }), name).toContain(name);
        expect(helmError({ ...baseValues(), extraVolumeMounts: [{ name, mountPath: '/x' }] }), name).toContain(name);
      }
    });
  });

  describe('05-02b prod exposure', () => {
    const prod = (over: Obj = {}): Obj => ({ ...baseValues(), stralfors: { env: 'prod' }, ...over });
    it('renders prod with an internal ingress that has a className', () => {
      expect(helmError(prod())).toBe('');
    });
    it('fails without an enabled internal ingress', () => {
      const v = prod();
      v.ingress = {};
      v.extraHostnames = [];
      expect(helmError(v)).toContain('ingress.internal.enabled');
      const w = prod();
      w.ingress.internal.enabled = false;
      w.extraHostnames = ['only.example.invalid'];
      expect(helmError(w)).toContain('ingress.internal.enabled');
    });
    it('fails when the internal ingress has no className', () => {
      const v = prod();
      v.ingress.internal.className = '';
      expect(helmError(v)).toContain('ingress.internal.className');
    });
    it('fails with extraHostnames', () => {
      expect(helmError(prod({ extraHostnames: ['x.example.invalid'] }))).toContain('extraHostnames');
    });
    it('does not apply to test', () => {
      expect(helmError({ ...baseValues(), extraHostnames: ['x.example.invalid'] })).toBe('');
    });
  });

  describe('mixed TEST and PROD profiles', () => {
    const mixed = (over: Obj = {}): Obj => {
      const v = baseValues();
      v.profiles = [{ id: 'test-a', country: 'XX', secretName: 'example-profile-a' }, { id: 'prod-a', country: 'XX', secretName: 'example-profile-b', env: 'prod' }];
      return { ...v, ...over };
    };
    it('renders <P>_ENV only for profiles that set env', () => {
      const docs = render(mixed());
      expect(envVal(docs, `${profilePrefix('prod-a')}_ENV`)).toBe('prod');
      expect(envMap(docs)[`${profilePrefix('test-a')}_ENV`]).toBeUndefined();
    });
    it('renders no profile _ENV name when no profile sets env', () => {
      expect(Object.keys(envMap(render(full()))).filter((n) => n.startsWith('STRALFORS_PROFILE_') && n.endsWith('_ENV'))).toEqual([]);
    });
    it('schema rejects a profile env other than test or prod', () => {
      for (const env of ['PROD', 'staging']) {
        const v = baseValues();
        v.profiles[0].env = env;
        expect(helmError(v), env).toMatch(/env/);
      }
    });
    it('every prod guard fires for stralfors.env=test with one prod profile', () => {
      expect(helmError(mixed({ stralfors: { env: 'test', allowWrite: true } }))).toContain('allowWrite is never allowed with env=prod');
      const pub = mixed();
      pub.ingress.public = { enabled: true, className: 'example', hosts: [{ host: 'pub.example.invalid', paths: [{ path: '/', pathType: 'Prefix' }] }] };
      expect(helmError(pub)).toContain('public ingress is not allowed with env=prod');
      const off = mixed();
      off.ingress.internal.enabled = false;
      off.extraHostnames = ['only.example.invalid'];
      expect(helmError(off)).toContain('ingress.internal.enabled');
      const cls = mixed();
      cls.ingress.internal.className = '';
      expect(helmError(cls)).toContain('ingress.internal.className');
      expect(helmError(mixed({ extraHostnames: ['x.example.invalid'] }))).toContain('extraHostnames');
    });
    it('stralfors.env=prod with only a test profile is still guarded', () => {
      const v = baseValues();
      v.profiles[0].env = 'test';
      v.stralfors = { env: 'prod', allowWrite: true };
      expect(helmError(v)).toContain('allowWrite is never allowed with env=prod');
    });
    it('renders a valid mixed release', () => {
      expect(helmError(mixed())).toBe('');
    });
    describe('minimum image for per-profile env', () => {
      const withTag = (tag: string, env = true): Obj => {
        const v = mixed({ image: { tag } });
        if (!env) delete v.profiles[1].env;
        return v;
      };
      it('refuses a semver tag below 0.7.0', () => {
        for (const tag of ['0.6.0', 'v0.6.9']) expect(helmError(withTag(tag)), tag).toContain('0.7.0');
        expect(helmError(withTag('0.6.0'))).toContain('PROD credentials');
      });
      it('accepts 0.7.0 and above', () => {
        for (const tag of ['0.7.0', 'v1.0.0']) expect(helmError(withTag(tag)), tag).toBe('');
      });
      it('accepts non-semver tags', () => {
        for (const tag of ['latest', 'sha-abc1234', '0.0.0-example']) expect(helmError(withTag(tag)), tag).toBe('');
      });
      it('does not apply when no profile sets env', () => {
        expect(helmError(withTag('0.6.0', false))).toBe('');
      });
    });
  });

  describe('L5 certReloadS bound', () => {
    const withReload = (n: number) => ({ ...baseValues(), stralfors: { certReloadS: n } });
    it('rejects 2147484 naming the key', () => {
      expect(helmError(withReload(2147484))).toMatch(/certReloadS/);
    });
    it('renders 2147483', () => {
      expect(helmError(withReload(2147483))).toBe('');
      expect(envVal(render(withReload(2147483)), 'STRALFORS_CERT_RELOAD_S')).toBe('2147483');
    });
  });

  describe('README documents every variable the server reads', () => {
    it('every OTEL_/MCP_/STRALFORS_ variable read in src is in a README table row', () => {
      const documented = new Set([...readme.matchAll(/^\|[^\n]*$/gm)].flatMap((m) => m[0].match(NAME) ?? []));
      const missing = [...serverNames].filter((n) => !documented.has(n)).sort();
      expect(missing, `undocumented in README tables: ${missing.join(', ')}`).toEqual([]);
    });
  });

  describe('AC-7 chart and server agree', () => {
    const emitted = () => Object.keys(envMap(render(full()))).filter((n) => /^(STRALFORS|MCP|OTEL)_/.test(n));
    it('every emitted variable is one the server reads', () => {
      const names = emitted();
      expect(names.length).toBeGreaterThan(15);
      const unknown: string[] = [];
      for (const n of names) {
        const m = /^STRALFORS_PROFILE_(?:TEST_A|TEST_B)(_[A-Z0-9_]+)$/.exec(n);
        if (m ? !profileSuffixes.has(m[1]!) : !serverNames.has(n)) unknown.push(n);
      }
      expect(unknown).toEqual([]);
    });
    it('every required server variable is emitted', () => {
      const names = new Set(emitted());
      for (const n of requiredServer) expect(names.has(n), n).toBe(true);
      for (const id of ['test-a', 'test-b']) for (const s of requiredProfileSuffixes) expect(names.has(`${profilePrefix(id)}${s}`), `${id}${s}`).toBe(true);
    });
    it('emits the optional server variables when configured', () => {
      const names = new Set(emitted());
      for (const n of ['STRALFORS_ALLOW_WRITE', 'STRALFORS_PROD_VALIDATE_ENABLED', 'STRALFORS_CERT_RELOAD_S', 'MCP_ORIGINS', 'MCP_DRAIN_MS', 'OTEL_EXPORTER_OTLP_ENDPOINT', 'OTEL_EXPORTER_OTLP_HEADERS']) expect(names.has(n), n).toBe(true);
    });
  });
});

// ---- 05-03a: opt-in PrometheusRule and ServiceMonitor ----
import { INSTRUMENTS } from '../src/telemetry/instruments.ts';

const promNames = (): Set<string> => {
  const s = new Set<string>();
  for (const i of Object.values(INSTRUMENTS) as { name: string; kind: string }[]) {
    const b = i.name.replaceAll('.', '_');
    if (i.kind === 'observable_gauge') s.add(b); // counters and histograms are only exported with a suffix
    for (const x of i.kind === 'counter' ? ['_total'] : i.kind === 'histogram' ? ['_count', '_sum', '_bucket'] : []) s.add(b + x);
  }
  return s;
};
// metrics owned by other components the alerts depend on (documented in the runbook)
const EXTERNAL = new Set(['kube_pod_container_status_restarts_total']);
const METRIC = /\b(?:stralfors|mcp|http_server|kube)_[a-z_]+\b/g;
const slug = (h: string) => h.toLowerCase().replace(/[^a-z0-9 -]/g, '').trim().replaceAll(' ', '-');
const runbook = existsSync(join(ROOT, 'docs', 'runbook.md')) ? readFileSync(join(ROOT, 'docs', 'runbook.md'), 'utf8') : '';
const runbookSlugs = new Set([...runbook.matchAll(/^#{2,4} (.+)$/gm)].map((m) => slug(m[1]!)));

const WRITE_BLOCKED_EXPR = 'sum by (namespace, job) (increase(stralfors_write_blocked_total[5m])) > 0 or sum by (namespace, job) (stralfors_write_blocked_total unless stralfors_write_blocked_total offset 5m) > 0';

describe.skipIf(!helmOk)('05-03a alerts and ServiceMonitor', () => {
  const on = (): Obj => ({ ...baseValues(), prometheusRule: { enabled: true, runbookUrl: 'https://runbook.example.invalid/runbook.md', labels: { release: 'example' } }, serviceMonitor: { enabled: true, interval: '30s', labels: { release: 'example' } } });
  const rules = (docs: Obj[]): Obj[] => kind(docs, 'PrometheusRule')[0].spec.groups.flatMap((g: Obj) => g.rules);

  it('renders neither object by default', () => {
    const docs = render(baseValues());
    expect(kind(docs, 'PrometheusRule')).toHaveLength(0);
    expect(kind(docs, 'ServiceMonitor')).toHaveLength(0);
  });
  it('renders one alert per concern with severity and a runbook annotation', () => {
    const rs = rules(render(on()));
    const names = rs.map((r) => r.alert);
    for (const n of ['StralforsMcpUpstreamErrors', 'StralforsMcpVendorDown', 'StralforsMcpCertExpirySoon', 'StralforsMcpCertExpiryCritical', 'StralforsMcpTokenListStale', 'StralforsMcpCredentialReloadFailing', 'StralforsMcpServerErrors', 'StralforsMcpRestarting']) expect(names, n).toContain(n);
    for (const r of rs) {
      expect(['warning', 'critical'], r.alert).toContain(r.labels.severity);
      expect(r.annotations.runbook_url, r.alert).toMatch(/^https:\/\/runbook\.example\.invalid\/runbook\.md#[a-z0-9-]+$/);
    }
  });
  it('the exporter-name set has no bare counter or histogram names', () => {
    const n = promNames();
    for (const bare of ['stralfors_requests', 'http_server_request_duration', 'mcp_tool_calls']) expect(n.has(bare), bare).toBe(false);
    expect(n.has('stralfors_up')).toBe(true);
  });
  it('ratio alerts aggregate per namespace and job so releases cannot mask each other', () => {
    const ratios = rules(render(on())).filter((r) => r.expr.includes(' / '));
    expect(ratios.map((r) => r.alert).sort()).toEqual(['StralforsMcpServerErrors', 'StralforsMcpUpstreamErrors']);
    for (const r of ratios) {
      const sums = r.expr.match(/\bsum\b(?: by \([^)]*\))? \(/g) ?? [];
      expect(sums.length, r.alert).toBe(2);
      for (const x of sums) expect(x, r.alert).toMatch(/sum by \(namespace, job\) \(/);
    }
  });
  it('07-01: StralforsMcpWriteBlocked fires on the first blocked write, critical, no env filter, no delay', () => {
    const r = rules(render(on())).find((x) => x.alert === 'StralforsMcpWriteBlocked');
    expect(r).toBeDefined();
    // increase() catches later blocks; the second leg catches a pod whose first scraped sample is already above 0 (blocked before the first scrape);
    // one release serves one env, so no env filter
    expect(r!.expr).toBe(WRITE_BLOCKED_EXPR);
    expect(r!.for).toBeUndefined();
    expect(r!.labels.severity).toBe('critical');
    expect(r!.annotations.runbook_url).toBe('https://runbook.example.invalid/runbook.md#write-blocked');
    expect(runbookSlugs.has('write-blocked')).toBe(true);
  });
  it('labels the rule object with prometheusRule.labels', () => {
    expect(kind(render(on()), 'PrometheusRule')[0].metadata.labels.release).toBe('example');
  });
  it('uses only metric names the server emits (or documented external ones)', () => {
    const known = promNames();
    for (const r of rules(render(on()))) {
      const used = r.expr.match(METRIC) ?? [];
      expect(used.length, r.alert).toBeGreaterThan(0);
      for (const m of used) expect(known.has(m) || EXTERNAL.has(m), `${r.alert}: ${m}`).toBe(true);
    }
  });
  it('every runbook_url anchor is a heading in docs/runbook.md', () => {
    expect(runbookSlugs.size, 'docs/runbook.md is missing or has no headings (Stryker sandbox must include docs/)').toBeGreaterThan(0);
    for (const r of rules(render(on()))) expect(runbookSlugs.has(String(r.annotations.runbook_url).split('#')[1]!), r.alert).toBe(true);
  });
  it('the ServiceMonitor selects the metrics Service by port name', () => {
    const sm = kind(render(on()), 'ServiceMonitor')[0];
    expect(sm.spec.endpoints).toEqual([{ port: 'metrics', interval: '30s', path: '/metrics' }]);
    expect(sm.spec.selector.matchLabels['app.kubernetes.io/name']).toBe('stralforsmcp');
    expect(sm.metadata.labels.release).toBe('example');
  });
  it('rejects unknown keys and a malformed interval', () => {
    expect(helmError({ ...baseValues(), prometheusRule: { enabled: true, bogus: 1 } })).toMatch(/additional|bogus/i);
    expect(helmError({ ...baseValues(), serviceMonitor: { enabled: true, interval: 'soon' } })).toMatch(/interval|pattern/i);
  });
  it('passes helm lint --strict with both enabled', () => {
    const r = spawnSync(HELM, ['lint', '--strict', CHART, '-f', valuesFile(on())], { encoding: 'utf8' });
    expect(r.status, r.stdout + r.stderr).toBe(0);
  });
});

// ---- 07-02: alert routing labels and the opt-in Grafana dashboard ----
describe.skipIf(!helmOk)('07-02 alertLabels and Grafana dashboard', () => {
  const rulesOf = (v: Obj): Obj[] => kind(render(v), 'PrometheusRule')[0].spec.groups.flatMap((g: Obj) => g.rules);
  const withRules = (extra: Obj = {}): Obj => ({ ...baseValues(), prometheusRule: { enabled: true, ...extra } });
  const dash = (extra: Obj = {}): Obj => ({ ...baseValues(), grafanaDashboard: { enabled: true, ...extra } });
  const cm = (docs: Obj[]) => kind(docs, 'ConfigMap').filter((c) => Object.keys(c.data ?? {}).some((k) => k.endsWith('.json')));
  const json = (docs: Obj[]): Obj => JSON.parse(Object.values(cm(docs)[0].data as Record<string, string>)[0]!);
  const exprs = (d: Obj): string[] => (d.panels as Obj[]).flatMap((p) => ((p.targets ?? []) as Obj[]).map((t) => String(t.expr)));

  it('AC-1a: alertLabels reach every alert; severity stays the rule\'s own', () => {
    const plain = rulesOf(withRules());
    const routed = rulesOf(withRules({ alertLabels: { team: 'example-team', severity: 'none' } }));
    expect(routed).toHaveLength(plain.length);
    routed.forEach((r, i) => {
      expect(r.labels.team, r.alert).toBe('example-team');
      expect(r.labels.severity, r.alert).toBe(plain[i]!.labels.severity);
      expect(r.expr, r.alert).toBe(plain[i]!.expr);
    });
    for (const r of plain) expect(Object.keys(r.labels), r.alert).toEqual(['severity']);
  });
  it('AC-1a: alertLabels values must be strings', () => {
    expect(helmError(withRules({ alertLabels: { team: 1 } }))).toMatch(/alertLabels/);
  });

  it('AC-1: no dashboard by default', () => {
    expect(cm(render(baseValues()))).toHaveLength(0);
  });
  it('AC-1: one ConfigMap with the sidecar label and annotations from values', () => {
    const docs = render(dash({ annotations: { grafana_folder: 'Example' } }));
    expect(cm(docs)).toHaveLength(1);
    expect(cm(docs)[0].metadata.labels.grafana_dashboard).toBe('1');
    expect(cm(docs)[0].metadata.annotations.grafana_folder).toBe('Example');
    expect(cm(render(dash({ labels: { custom_dash: 'yes' } })))[0].metadata.labels).toMatchObject({ custom_dash: 'yes' });
  });
  it('AC-1: valid JSON, fixed title, uid from values, datasource/namespace/job variables', () => {
    const d = json(render(dash()));
    expect(d.uid).toBe('stralforsmcp');
    expect(d.title).toBe('stralforsmcp');
    expect(json(render(dash({ uid: 'stralforsmcp-prod' }))).uid).toBe('stralforsmcp-prod');
    // the sidecar writes each data key as a file: the key follows the uid so two releases cannot overwrite each other
    expect(Object.keys(cm(render(dash()))[0].data)).toEqual(['stralforsmcp.json']);
    expect(Object.keys(cm(render(dash({ uid: 'stralforsmcp-prod' })))[0].data)).toEqual(['stralforsmcp-prod.json']);
    expect((d.templating.list as Obj[]).map((v) => v.name)).toEqual(['datasource', 'namespace', 'job']);
  });
  it('AC-1: every metric in every panel is one the server exports (or a documented external one)', () => {
    const known = promNames();
    const used = new Set(exprs(json(render(dash()))).flatMap((e) => e.match(METRIC) ?? []));
    expect(used.size).toBeGreaterThan(5);
    for (const m of used) expect(known.has(m) || EXTERNAL.has(m), m).toBe(true);
  });
  it('AC-1: every query is scoped by the namespace and job variables, nothing hard-coded', () => {
    const d = json(render(dash()));
    for (const e of exprs(d)) {
      expect(e, e).toMatch(/namespace=~"\$namespace"/);
      expect(e, e).toMatch(/job=~"\$job"/);
    }
    expect(JSON.stringify(d)).not.toMatch(/stralforsmcp-stg|"rel-|example\.invalid/);
    for (const p of d.panels as Obj[]) if (p.datasource) expect(p.datasource.uid, p.title).toBe('${datasource}');
  });
  it('AC-1: has the agreed panels', () => {
    const titles = (json(render(dash())).panels as Obj[]).map((p) => p.title);
    for (const t of ['Vendor health', 'Vendor error ratio', 'Blocked writes', 'Tool calls by outcome', 'Tool call p95 duration', 'Auth rejections', 'Rate limited', 'Certificate expiry (days)', 'Token list stale', 'Credential reload failures', 'HTTP 5xx ratio', 'Restarts']) expect(titles, t).toContain(t);
  });
  it('certificate expiry is a plain number of days (Grafana duration units round it into weeks)', () => {
    const p = (json(render(dash())).panels as Obj[]).find((x) => x.title === 'Certificate expiry (days)')!;
    expect(p.fieldConfig.defaults.unit).toBe('none');
    expect(p.fieldConfig.defaults.decimals).toBe(0);
  });
  it('AC-1: the ConfigMap stays under 1 MiB and helm lint --strict passes', () => {
    expect(JSON.stringify(cm(render(dash()))[0].data).length).toBeLessThan(1024 * 1024);
    const r = spawnSync(HELM, ['lint', '--strict', CHART, '-f', valuesFile(dash())], { encoding: 'utf8' });
    expect(r.status, r.stdout + r.stderr).toBe(0);
  });
  it('AC-1a: the dashboard uid must be a Grafana-safe slug', () => {
    expect(helmError(dash({ uid: 'has space' }))).toMatch(/uid/);
  });
});

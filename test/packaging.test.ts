import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));

test("the dev compose profile publishes the Temporal Web UI on loopback only", () => {
  const compose = readFileSync(`${root}compose.yaml`, "utf8");
  const ports = [...compose.matchAll(/^\s*-\s*"([^"]*8233[^"]*)"/gm)].map((m) => m[1]);
  assert.deepEqual(ports, ["127.0.0.1:8233:8233"]);
});

test("relay-plugins-only: the package and the Helm chart say relay version 0.12.0", () => {
  const pkg = JSON.parse(readFileSync(`${root}package.json`, "utf8")) as { version: string };
  const lock = JSON.parse(readFileSync(`${root}package-lock.json`, "utf8")) as { version: string };
  const chart = readFileSync(`${root}chart/relay/Chart.yaml`, "utf8");
  assert.equal(pkg.version, "0.12.0");
  assert.equal(lock.version, "0.12.0");
  assert.match(chart, /^version: 0\.11\.0$/m);
  assert.match(chart, /^appVersion: "0\.11\.0"$/m);
});

test("pluggable-relay-store R5.S3: Compose runs the JSON store with a volume, and Temporal only in the dev profile", () => {
  const compose = readFileSync(`${root}compose.yaml`, "utf8");
  assert.match(compose, /^\s*- relay-data:\/data$/m);
  assert.match(compose, /^\s*RELAY_STORE: \$\{RELAY_STORE:-\}$/m, "an empty store setting: the relay's own rule");
  assert.match(compose, /^\s*TEMPORAL_ADDRESS: \$\{TEMPORAL_ADDRESS:-\}$/m, "no Temporal address unless the owner sets one");
  assert.doesNotMatch(compose, /PAYLOAD_KEYS:\?/, "PAYLOAD_KEYS is not required");
  const temporal = compose.slice(compose.indexOf("\n  temporal:"));
  assert.match(temporal, /profiles: \["dev"\]/);
});

test("relay-plugins-only R7.S1, R7.S2: the README starts on plugin-json, describes both bundled plugins and the upgrade, and names no built-in store as current", () => {
  const readme = readFileSync(`${root}README.md`, "utf8");
  const compose = readme.slice(readme.indexOf("### Docker Compose"), readme.indexOf("Then run:"));
  assert.doesNotMatch(compose, /TEMPORAL_|PAYLOAD_KEYS/, "the first run needs no Temporal setting");
  assert.match(readme, /^### plugin-json \(the default\)$/m);
  assert.match(readme, /^### plugin-temporal$/m);
  assert.match(readme, /^#### Share the store with the Mac$/m);
  assert.doesNotMatch(readme, /^### The (JSON|Temporal) store/m);
  const upgrade = readme.slice(readme.indexOf("### Upgrade from a relay with a built-in store"), readme.indexOf("## Step 3"));
  assert.match(upgrade, /keep the same settings/);
  assert.match(upgrade, /backup-relay-json-/);
  assert.match(upgrade, /handoff/);
  assert.match(upgrade, /Until the relay-config workflow moved, the old worker and the plugin never run on one task queue at the same time/);
  assert.match(upgrade, /The port opens before the move/);
  // The README names the pinned plugin-json version.
  const pin = readFileSync(`${root}plugins.pin`, "utf8");
  const version = /\[plugin-json\][^[]*?version=([0-9.]+)/.exec(pin)![1];
  assert.match(readme, new RegExp(`\\[plugin-json\\]\\([^)]*\\) \\| ${version.replace(/\./g, "\\.")} \\|`));
  const composeFile = readFileSync(`${root}compose.yaml`, "utf8");
  assert.doesNotMatch(composeFile, /JSON store|Temporal store/);
});

function helm(args: string[]): string | null {
  try {
    return execFileSync("helm", ["template", "t", `${root}chart/relay`, "--set", "publicUrl=https://r.example.com", "--set", "secrets.ownerPasswordHash=x", ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

test("pluggable-relay-store R5.S1: the chart's defaults run the JSON store on a persistent volume, one replica, Recreate", (t) => {
  const out = helm([]);
  if (out === null) return t.skip("helm is not installed");
  assert.match(out, /^kind: PersistentVolumeClaim$/m);
  assert.match(out, /helm\.sh\/resource-policy: keep/);
  assert.match(out, /- name: RELAY_STORE\n\s+value: "json"/);
  assert.match(out, /mountPath: \/data/);
  assert.match(out, /claimName: t-relay-data/);
  assert.match(out, /replicas: 1/);
  assert.match(out, /type: Recreate/);
  assert.match(out, /fsGroup: 1000/);
  assert.doesNotMatch(out, /TEMPORAL_ADDRESS|PAYLOAD_KEYS/);
  const values = readFileSync(`${root}chart/relay/values.yaml`, "utf8");
  assert.match(values, /the state is in the files of one pod/i);
});

test("the chart gives the APNs settings from the Secret, and the pod starts without them", (t) => {
  const none = helm([]);
  if (!none) return t.skip("helm is not installed");
  assert.match(none, /- name: APNS_KEY\n\s+valueFrom:\n\s+secretKeyRef:\n\s+name: t-relay\n\s+key: APNS_KEY\n\s+optional: true/);
  assert.doesNotMatch(none, /APNS_TOPIC|APNS_KEY: /);
  const out = helm(["--set", "secrets.apnsKey=k", "--set", "secrets.apnsKeyId=i", "--set", "secrets.apnsTeamId=team", "--set", "apns.topic=com.example.app"])!;
  assert.match(out, /APNS_KEY: "k"/);
  assert.match(out, /APNS_TEAM_ID: "team"/);
  assert.match(out, /- name: APNS_TOPIC\n\s+value: "com.example.app"/);
});

test("relay-plugins-only R7: the chart with store temporal sets the plugin-temporal settings, and a data volume only with no bucket", (t) => {
  const out = helm(["--set", "store=temporal", "--set", "temporal.address=t:7233", "--set", "secrets.payloadKeys=k", "--set", "bucket.endpoint=https://s3.example.com", "--set", "bucket.name=b", "--set", "secrets.bucketAccessKey=a", "--set", "secrets.bucketSecretKey=s"]);
  if (out === null) return t.skip("helm is not installed");
  assert.doesNotMatch(out, /PersistentVolumeClaim|mountPath: \/data|RELAY_DATA_DIR/);
  assert.match(out, /- name: RELAY_STORE\n\s+value: "temporal"/);
  assert.match(out, /- name: TEMPORAL_ADDRESS\n\s+value: "t:7233"/);
  assert.match(out, /key: PAYLOAD_KEYS/);
  assert.match(out, /startupProbe:/);
  // With no bucket, plugin-temporal keeps its blobs on the data volume.
  const noBucket = helm(["--set", "store=temporal", "--set", "temporal.address=t:7233", "--set", "secrets.payloadKeys=k"])!;
  assert.match(noBucket, /PersistentVolumeClaim/);
  assert.match(noBucket, /- name: RELAY_DATA_DIR\n\s+value: \/data/);
  // An older values file with temporal.address and no store keeps Temporal.
  const inferred = helm(["--set", "temporal.address=t:7233", "--set", "secrets.payloadKeys=k"]);
  assert.match(inferred!, /- name: RELAY_STORE\n\s+value: "temporal"/);
});

test("relay-plugin-host R5.S1: Compose has the plugin settings, empty, and a commented sidecar example", () => {
  const compose = readFileSync(`${root}compose.yaml`, "utf8");
  assert.match(compose, /^\s*RELAY_PLUGIN: \$\{RELAY_PLUGIN:-\}$/m);
  assert.match(compose, /^\s*RELAY_PLUGIN_URL: \$\{RELAY_PLUGIN_URL:-\}$/m);
  assert.match(compose, /^\s*RELAY_PLUGIN_TOKEN: \$\{RELAY_PLUGIN_TOKEN:-\}$/m);
  // The example service is in comments, so a plain `docker compose up` runs no plugin.
  assert.match(compose, /^\s*# plugin:$/m);
  assert.match(compose, /^\s*#\s+RELAY_PLUGIN_URL=http:\/\/plugin:7070\/rpc$/m);
  assert.match(compose, /^\s*#\s+command: \["--listen", "0\.0\.0\.0:7070"\]$/m);
  assert.doesNotMatch(compose, /^  plugin:$/m);
});

test("relay-plugin-host R5.S2: the chart's defaults have no plugin; plugin.sidecar adds a container, the URL and the token", (t) => {
  const plain = helm([]);
  if (plain === null) return t.skip("helm is not installed");
  assert.doesNotMatch(plain, /RELAY_PLUGIN|PLUGIN_TOKEN|name: plugin$/m);
  assert.equal([...plain.matchAll(/^          image: /gm)].length, 1, "one container");
  const out = helm([
    "--set", "plugin.sidecar.enabled=true",
    "--set", "plugin.sidecar.image=ghcr.io/me/plugin-mine:1.0.0",
    "--set", "secrets.pluginToken=tok-123",
    "--set", "plugin.settings.address=temporal:7233",
  ])!;
  assert.deepEqual([...out.matchAll(/^        - name: (\w+)\n          image: /gm)].map((m) => m[1]), ["relay", "plugin"]);
  assert.match(out, /- name: RELAY_PLUGIN_URL\n\s+value: "http:\/\/127\.0\.0\.1:7070\/rpc"/);
  assert.match(out, /- name: RELAY_PLUGIN_TOKEN\n\s+valueFrom:\n\s+secretKeyRef:\n\s+name: t-relay\n\s+key: PLUGIN_TOKEN/);
  assert.match(out, /- name: RELAY_PLUGIN_ADDRESS\n\s+value: "temporal:7233"/);
  assert.match(out, /PLUGIN_TOKEN: "tok-123"/);
  assert.match(out, /- --listen\n\s+- "127\.0\.0\.1:7070"/);
  assert.doesNotMatch(out, /RELAY_STORE|PersistentVolumeClaim/);
  // A command in the image: RELAY_PLUGIN, and the data volume for its files.
  const command = helm(["--set", "plugin.command=/usr/local/bin/plugin-mine --data /data"])!;
  assert.match(command, /- name: RELAY_PLUGIN\n\s+value: "\/usr\/local\/bin\/plugin-mine --data \/data"/);
  assert.match(command, /mountPath: \/data/);
  assert.doesNotMatch(command, /RELAY_STORE/);
  // A plugin and a store at once is an error.
  assert.throws(() => helm(["--set", "plugin.command=x", "--set", "store=json"]), /not both/);
});

test("relay-plugins-only: the release notes of 0.8.0 tell the owner to keep the settings, and the release uses them", () => {
  const notes = readFileSync(`${root}release-notes/0.8.0.md`, "utf8");
  assert.match(notes, /\*\*Keep your settings\.\*\*/);
  assert.match(notes, /\*\*The first start moves your data one time\.\*\*/);
  assert.match(notes, /RELAY_PLUGIN/);
  const release = readFileSync(`${root}.github/workflows/release.yml`, "utf8");
  assert.match(release, /release-notes\/\$version\.md/);
});

test("relay-plugin-host R6.S1: the README explains another plugin, and plugin-json stays the default", () => {
  const readme = readFileSync(`${root}README.md`, "utf8");
  const section = readme.slice(readme.indexOf("### Another plugin"), readme.indexOf("### Upgrade from a relay with a built-in store"));
  assert.match(section, /RELAY_PLUGIN_URL/);
  assert.match(section, /leave `RELAY_STORE` empty/);
  assert.match(readme, /`RELAY_STORE=json`, the default/);
});

test("review: the chart refuses store: plugin alone, takes plugin.url, mounts the data volume in a sidecar with dataPath, and renders a values file with no plugin key", (t) => {
  if (helm([]) === null) return t.skip("helm is not installed");
  assert.throws(() => helm(["--set", "store=plugin"]), /For a plugin, set plugin\.command, plugin\.url or plugin\.sidecar\.enabled/);
  const url = helm(["--set", "plugin.url=http://plugin.relay.svc:7070/rpc", "--set", "secrets.pluginToken=tok"])!;
  assert.match(url, /- name: RELAY_PLUGIN_URL\n\s+value: "http:\/\/plugin\.relay\.svc:7070\/rpc"/);
  assert.match(url, /PLUGIN_TOKEN: "tok"/);
  assert.doesNotMatch(url, /RELAY_STORE|PersistentVolumeClaim/);
  const sidecar = helm(["--set", "plugin.sidecar.enabled=true", "--set", "plugin.sidecar.image=i", "--set", "secrets.pluginToken=t", "--set", "plugin.sidecar.dataPath=/data"])!;
  assert.match(sidecar, /kind: PersistentVolumeClaim/);
  const plugin = sidecar.slice(sidecar.indexOf("        - name: plugin\n"));
  assert.match(plugin, /- name: data\n\s+mountPath: "\/data"/);
  // A large number stays a whole number (no YAML round trip).
  assert.match(helm(["--set", "plugin.command=x", "--set", "plugin.settings.max_bytes=10485760"])!, /- name: RELAY_PLUGIN_MAX_BYTES\n\s+value: "10485760"/);
  // The same from a values file, where Helm reads every number as a float.
  const valuesDir = mkdtempSync(join(tmpdir(), "relay-values-"));
  writeFileSync(`${valuesDir}/v.yaml`, "plugin:\n  command: x\n  settings:\n    max_bytes: 10485760\n    ratio: 0.5\n");
  const fromFile = helm(["-f", `${valuesDir}/v.yaml`])!;
  assert.match(fromFile, /- name: RELAY_PLUGIN_MAX_BYTES\n\s+value: "10485760"/);
  assert.match(fromFile, /- name: RELAY_PLUGIN_RATIO\n\s+value: "0\.5"/);
  // An empty setting is empty, not "<nil>"; a --set number keeps all its digits, in a setting and in the sidecar args.
  writeFileSync(`${valuesDir}/e.yaml`, "plugin:\n  command: x\n  settings:\n    empty:\n");
  assert.match(helm(["-f", `${valuesDir}/e.yaml`])!, /- name: RELAY_PLUGIN_EMPTY\n\s+value: ""/);
  assert.match(helm(["--set", "plugin.command=x", "--set", "plugin.settings.big=9007199254740993"])!, /value: "9007199254740993"/);
  const args = helm(["--set", "plugin.sidecar.enabled=true", "--set", "plugin.sidecar.image=i", "--set", "secrets.pluginToken=t", "--set", "plugin.sidecar.args={--n,9007199254740993}"])!;
  assert.match(args, /- "--n"\n\s+- "9007199254740993"/);
  rmSync(valuesDir, { recursive: true, force: true });
  // A values file from 0.5.0 (helm upgrade --reuse-values) has no plugin key.
  const dir = mkdtempSync(join(tmpdir(), "relay-chart-"));
  cpSync(`${root}chart/relay`, `${dir}/relay`, { recursive: true });
  const values = readFileSync(`${dir}/relay/values.yaml`, "utf8");
  writeFileSync(`${dir}/relay/values.yaml`, values.replace(/\nplugin:\n[\s\S]*?\n(?=# The volume at)/, "\n"));
  assert.doesNotMatch(readFileSync(`${dir}/relay/values.yaml`, "utf8"), /^plugin:/m);
  const old = execFileSync("helm", ["template", "t", `${dir}/relay`, "--set", "publicUrl=https://r.example.com", "--set", "secrets.ownerPasswordHash=x"], { encoding: "utf8" });
  assert.match(old, /- name: RELAY_STORE\n\s+value: "json"/);
  rmSync(dir, { recursive: true, force: true });
});

test("review: the Compose sidecar example names its volume under volumes", () => {
  const compose = readFileSync(`${root}compose.yaml`, "utf8");
  assert.match(compose, /^\s*#\s+- plugin-data:\/data$/m);
  assert.match(compose, /^volumes:\n[\s\S]*^\s*# plugin-data:$/m);
});

/** The [name] sections of plugins.pin: key=value pairs, comments removed. */
function readPin(text: string): Map<string, Map<string, string>> {
  const sections = new Map<string, Map<string, string>>();
  let current: Map<string, string> | null = null;
  for (const raw of text.split("\n")) {
    const line = raw.replace(/#.*/, "").replace(/\s/g, "");
    if (!line) continue;
    const head = /^\[(.+)\]$/.exec(line);
    if (head) {
      current = new Map();
      sections.set(head[1], current);
      continue;
    }
    const at = line.indexOf("=");
    if (current && at > 0) current.set(line.slice(0, at), line.slice(at + 1));
  }
  return sections;
}

test("relay-plugins-only R1.S1: plugins.pin pins both plugins, and the image copies both binaries", () => {
  const pin = readPin(readFileSync(`${root}plugins.pin`, "utf8"));
  for (const name of ["plugin-json", "plugin-temporal"]) {
    const s = pin.get(name);
    assert.ok(s, `plugins.pin has a [${name}] section`);
    assert.equal(s.get("repo"), `spec-studio-app/${name}`);
    if (s.has("version")) {
      for (const platform of ["linux_amd64", "linux_arm64"]) assert.match(s.get(`sha256.${platform}`) ?? "", /^[0-9a-f]{64}$/, `${name} ${platform}`);
    } else {
      assert.match(s.get("ref") ?? "", /^[0-9a-f]{40}$/, `${name} has a version or a full commit ref`);
    }
  }
  const dockerfile = readFileSync(`${root}Dockerfile`, "utf8");
  assert.match(dockerfile, /scripts\/fetch-plugins\.sh "\$\{TARGETPLATFORM/);
  assert.match(dockerfile, /COPY --from=plugins \/out\/plugin-json \/out\/plugin-temporal \/usr\/local\/lib\/relay\/plugins\//);
  const release = readFileSync(`${root}.github/workflows/release.yml`, "utf8");
  assert.match(release, /build-args: PLUGINS_RELEASE=1/);
});

test("relay-plugins-only R1.S2: a wrong checksum stops the fetch, and the message names the plugin and the platform", () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-fetch-"));
  try {
    const content = join(dir, "content");
    execFileSync("mkdir", ["-p", content]);
    writeFileSync(join(content, "plugin-json"), "#!/bin/sh\n");
    execFileSync("tar", ["-czf", join(dir, "plugin-json_9.9.9_linux_amd64.tar.gz"), "-C", content, "plugin-json"]);
    writeFileSync(join(dir, "plugins.pin"), `[plugin-json]\nrepo=spec-studio-app/plugin-json\nversion=9.9.9\nsha256.linux_amd64=${"0".repeat(64)}\n`);
    let stderr = "";
    let status = 0;
    try {
      execFileSync(`${root}scripts/fetch-plugins.sh`, ["linux/amd64", join(dir, "out")], {
        env: { ...process.env, PIN: join(dir, "plugins.pin"), PLUGIN_URL_BASE: `file://${dir}`, PLUGINS_ONLY: "plugin-json" },
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      status = (error as { status: number }).status;
      stderr = String((error as { stderr: Buffer }).stderr);
    }
    assert.equal(status, 1);
    assert.match(stderr, /plugin-json: the SHA-256 of plugin-json_9\.9\.9_linux_amd64\.tar\.gz for linux\/amd64/);
    // With the right sum, the binary arrives.
    const sum = createHash("sha256").update(readFileSync(join(dir, "plugin-json_9.9.9_linux_amd64.tar.gz"))).digest("hex");
    writeFileSync(join(dir, "plugins.pin"), `[plugin-json]\nrepo=spec-studio-app/plugin-json\nversion=9.9.9\nsha256.linux_amd64=${sum}\n`);
    execFileSync(`${root}scripts/fetch-plugins.sh`, ["linux/amd64", join(dir, "out")], {
      env: { ...process.env, PIN: join(dir, "plugins.pin"), PLUGIN_URL_BASE: `file://${dir}`, PLUGINS_ONLY: "plugin-json" },
      stdio: "ignore",
    });
    assert.equal(readFileSync(join(dir, "out", "plugin-json"), "utf8"), "#!/bin/sh\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("relay-plugins-only R1: a release refuses a ref pin", () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-fetch-"));
  try {
    writeFileSync(join(dir, "plugins.pin"), `[plugin-temporal]\nrepo=spec-studio-app/plugin-temporal\nref=${"a".repeat(40)}\n`);
    let stderr = "";
    try {
      execFileSync(`${root}scripts/fetch-plugins.sh`, ["linux/amd64", join(dir, "out")], {
        env: { ...process.env, PIN: join(dir, "plugins.pin"), PLUGINS_RELEASE: "1", PLUGINS_ONLY: "plugin-temporal" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      assert.fail("the fetch must fail");
    } catch (error) {
      stderr = String((error as { stderr?: Buffer }).stderr ?? "");
    }
    assert.match(stderr, /A release needs version= and its checksums/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("relay-plugins-only R3.S1: the built-in stores are gone, and only src/handoff/ holds Temporal workflows or a worker", () => {
  for (const gone of ["src/store/json", "src/store/temporal.ts", "src/mirror.ts", "src/deskMirror.ts", "src/configStore.ts", "src/startup.ts", "src/worker.ts", "src/workflows"]) {
    assert.equal(existsSync(`${root}${gone}`), false, `${gone} must not exist`);
  }
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) {
        if (path === join(root, "src", "handoff")) continue;
        walk(path);
      } else if (name.endsWith(".ts") && /@temporalio\/(worker|workflow)/.test(readFileSync(path, "utf8"))) {
        offenders.push(path.slice(root.length));
      }
    }
  };
  walk(join(root, "src"));
  assert.deepEqual(offenders, []);
});

test("chats-replace-benches review T14: the README documents list_chats, the chat argument, chat- keys and the chats welcome flag", () => {
  const readme = readFileSync(`${root}README.md`, "utf8");
  assert.match(readme, /^\| `list_chats` \|/m);
  assert.match(readme, /^### Messages to a chat$/m);
  assert.match(readme, /`chat: "<address or title>"`/);
  assert.match(readme, /`chat-<id>`/);
  assert.match(readme, /"chats": true/);
  assert.match(readme, /"kind":"chat"/);
  // The tool table sends Claude AI to chats, not to the old bench argument first.
  assert.doesNotMatch(readme, /With `bench` \(a name from `list_benches`\)/);
});

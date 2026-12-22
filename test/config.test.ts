import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { ConfigError, loadConfig, parsePayloadKeys, splitCommand } from "../src/config.js";

const BCRYPT = "$2b$12$" + "a".repeat(53);
const DATA_KEY = randomBytes(32).toString("base64");
const CONFIG_KEY = randomBytes(32).toString("base64");

export function validEnv(): Record<string, string> {
  return {
    PUBLIC_URL: "https://relay.example.com",
    OWNER_PASSWORD_HASH: BCRYPT,
    TEMPORAL_ADDRESS: "temporal.example.com:7233",
    PAYLOAD_KEYS: `data:d1:${DATA_KEY},config:c1:${CONFIG_KEY}`,
  };
}

function errorOf(env: Record<string, string>): string {
  try {
    loadConfig(env);
  } catch (error) {
    assert.ok(error instanceof ConfigError);
    return error.message;
  }
  assert.fail("loadConfig did not throw");
}

test("R1.S2: the Temporal store without TEMPORAL_ADDRESS fails with a message that names it and holds no value", () => {
  const env: Record<string, string> = { ...validEnv(), RELAY_STORE: "temporal" };
  delete env.TEMPORAL_ADDRESS;
  const message = errorOf(env);
  assert.match(message, /TEMPORAL_ADDRESS/);
  for (const secret of Object.values(env)) {
    assert.ok(!message.includes(secret), "the message holds a setting value");
  }
  for (const part of [DATA_KEY, CONFIG_KEY, BCRYPT]) assert.ok(!message.includes(part));
});

test("no settings: the message names each required setting of the JSON store", () => {
  const message = errorOf({});
  for (const name of ["PUBLIC_URL", "OWNER_PASSWORD_HASH"]) assert.match(message, new RegExp(name));
  for (const name of ["TEMPORAL_ADDRESS", "PAYLOAD_KEYS"]) assert.doesNotMatch(message, new RegExp(name));
});

test("pluggable-relay-store R4.S1: only PUBLIC_URL and OWNER_PASSWORD_HASH give the JSON store in /data", () => {
  const config = loadConfig({ PUBLIC_URL: "https://relay.example.com", OWNER_PASSWORD_HASH: BCRYPT });
  assert.equal(config.store, "json");
  assert.equal(config.storeReason, "default");
  assert.equal(config.dataDir, "/data");
  assert.equal(config.temporal, null);
  assert.equal(config.payloadKeys, null);
  const other = loadConfig({ PUBLIC_URL: "https://relay.example.com", OWNER_PASSWORD_HASH: BCRYPT, RELAY_DATA_DIR: "/var/relay" });
  assert.equal(other.dataDir, "/var/relay");
});

test("pluggable-relay-store R4.S2: TEMPORAL_ADDRESS without RELAY_STORE keeps the Temporal store of an older relay", () => {
  const config = loadConfig(validEnv());
  assert.equal(config.store, "temporal");
  assert.equal(config.storeReason, "temporal-address");
  assert.equal(config.temporal!.address, "temporal.example.com:7233");
  const json = loadConfig({ ...validEnv(), RELAY_STORE: "json" });
  assert.equal(json.store, "json");
  assert.equal(json.storeReason, "set");
  assert.equal(json.temporal, null);
});

test("pluggable-relay-store R4.S3: the Temporal store without its settings names them", () => {
  const base = { PUBLIC_URL: "https://relay.example.com", OWNER_PASSWORD_HASH: BCRYPT, RELAY_STORE: "temporal" };
  const both = errorOf(base);
  assert.match(both, /TEMPORAL_ADDRESS/);
  assert.match(both, /PAYLOAD_KEYS/);
  assert.match(both, /The Temporal store needs them/);
  assert.match(errorOf({ ...base, TEMPORAL_ADDRESS: "t:7233" }), /Missing required settings: PAYLOAD_KEYS\./);
});

test("pluggable-relay-store R4.S4: a store name that is not valid stops", () => {
  assert.equal(errorOf({ ...validEnv(), RELAY_STORE: "redis" }), "RELAY_STORE must be json or temporal.");
});

test("the defaults: namespace, deploy ID, task queue, plain auth, no bucket", () => {
  const config = loadConfig(validEnv());
  assert.equal(config.port, 8760);
  assert.equal(config.callTimeoutMs, 90_000);
  assert.equal(config.deployId, "default");
  assert.equal(config.temporal!.namespace, "default");
  assert.equal(config.temporal!.taskQueue, "relay-default");
  assert.equal(config.temporal!.auth, "plain");
  assert.equal(config.bucket, null);
  assert.equal(config.attachmentMaxBytes, 10 * 1024 * 1024);
  assert.equal(config.payloadKeys!.data[0].id, "d1");
  assert.equal(config.payloadKeys!.config[0].id, "c1");
});

test("OWNER_PASSWORD_HASH has no alias: LOGIN_PASSWORD_BCRYPT does not set it", () => {
  const env = validEnv();
  delete env.OWNER_PASSWORD_HASH;
  env.LOGIN_PASSWORD_BCRYPT = BCRYPT;
  assert.match(errorOf(env), /Missing required settings: OWNER_PASSWORD_HASH/);
});

test("the task queue follows DEPLOY_ID, and TASK_QUEUE overrides it", () => {
  assert.equal(loadConfig({ ...validEnv(), DEPLOY_ID: "loomis" }).temporal!.taskQueue, "relay-loomis");
  assert.equal(loadConfig({ ...validEnv(), DEPLOY_ID: "loomis", TASK_QUEUE: "q" }).temporal!.taskQueue, "q");
  assert.match(errorOf({ ...validEnv(), DEPLOY_ID: "Bad Id" }), /DEPLOY_ID/);
});

test("Temporal auth: plain, tls, api-key and mtls", () => {
  assert.equal(loadConfig({ ...validEnv(), TEMPORAL_AUTH: "plain" }).temporal!.auth, "plain");
  assert.equal(loadConfig({ ...validEnv(), TEMPORAL_AUTH: "tls" }).temporal!.auth, "tls");
  const cloud = loadConfig({ ...validEnv(), TEMPORAL_API_KEY: "key-123" });
  assert.equal(cloud.temporal!.auth, "api-key");
  const pem = "-----BEGIN CERTIFICATE-----\nx\n-----END CERTIFICATE-----";
  const mtls = loadConfig({ ...validEnv(), TEMPORAL_TLS_CERT: pem, TEMPORAL_TLS_KEY: pem });
  assert.equal(mtls.temporal!.auth, "mtls");
  assert.match(errorOf({ ...validEnv(), TEMPORAL_TLS_CERT: pem }), /TEMPORAL_TLS_KEY/);
  assert.match(errorOf({ ...validEnv(), TEMPORAL_AUTH: "api-key" }), /TEMPORAL_API_KEY/);
  const both = errorOf({ ...validEnv(), TEMPORAL_API_KEY: "key-123", TEMPORAL_TLS_CERT: pem, TEMPORAL_TLS_KEY: pem });
  assert.match(both, /not both/);
  assert.ok(!both.includes("key-123"));
  assert.match(errorOf({ ...validEnv(), TEMPORAL_AUTH: "magic" }), /TEMPORAL_AUTH/);
  assert.match(errorOf({ ...validEnv(), TEMPORAL_TLS_CERT: "/no/such/file", TEMPORAL_TLS_KEY: "/no/such/file" }), /TEMPORAL_TLS_CERT/);
});

test("the APNs settings: all three or none, with \\n in the key, and no value in an error", () => {
  assert.equal(loadConfig(validEnv()).apns, null);
  const pem = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }) as string;
  const apns = { APNS_KEY: pem.replace(/\n/g, "\\n"), APNS_KEY_ID: "KEYID12345", APNS_TEAM_ID: "TEAMID1234" };
  const config = loadConfig({ ...validEnv(), ...apns });
  assert.deepEqual(config.apns, { key: pem, keyId: "KEYID12345", teamId: "TEAMID1234", topic: "io.loomis.specstudio" });
  assert.equal(loadConfig({ ...validEnv(), ...apns, APNS_TOPIC: "com.example.app" }).apns?.topic, "com.example.app");
  for (const name of Object.keys(apns)) {
    assert.throws(() => loadConfig({ ...validEnv(), ...apns, [name]: undefined }), (e: Error) => e.message.includes(name) && !e.message.includes("BEGIN"));
  }
  assert.throws(() => loadConfig({ ...validEnv(), ...apns, APNS_KEY: "PRIVATE-VALUE" }), (e: Error) => /APNS_KEY is not a valid key/.test(e.message) && !e.message.includes("PRIVATE-VALUE"));
});

test("the bucket: all four settings or none", () => {
  const bucket = {
    BUCKET_ENDPOINT: "https://acct.r2.cloudflarestorage.com",
    BUCKET_NAME: "studio",
    BUCKET_ACCESS_KEY: "AKIA-secret-access",
    BUCKET_SECRET_KEY: "very-secret-key",
  };
  const config = loadConfig({ ...validEnv(), ...bucket });
  assert.equal(config.bucket?.name, "studio");
  assert.equal(config.bucket?.region, "auto");
  const partial: Record<string, string> = { ...validEnv(), ...bucket };
  delete partial.BUCKET_SECRET_KEY;
  const message = errorOf(partial);
  assert.match(message, /BUCKET_SECRET_KEY/);
  assert.ok(!message.includes("AKIA-secret-access"));
});

test("PAYLOAD_KEYS: errors name the setting and never the key", () => {
  const short = randomBytes(16).toString("base64");
  for (const bad of [
    `data:d1:${short},config:c1:${CONFIG_KEY}`,
    `data:d1:${DATA_KEY}`,
    `config:c1:${CONFIG_KEY}`,
    `other:x:${DATA_KEY},config:c1:${CONFIG_KEY}`,
    `data:d1:${DATA_KEY},config:d1:${CONFIG_KEY}`,
  ]) {
    const message = errorOf({ ...validEnv(), PAYLOAD_KEYS: bad });
    assert.match(message, /PAYLOAD_KEYS/);
    for (const key of [short, DATA_KEY, CONFIG_KEY]) assert.ok(!message.includes(key));
  }
  const keys = parsePayloadKeys(`data:d2:${DATA_KEY}, data:d1:${CONFIG_KEY}, config:c1:${CONFIG_KEY}`);
  assert.deepEqual(keys.data.map((k) => k.id), ["d2", "d1"]);
});

test("other settings: bad values name the setting", () => {
  assert.match(errorOf({ ...validEnv(), PUBLIC_URL: "not a url" }), /PUBLIC_URL/);
  assert.match(errorOf({ ...validEnv(), OWNER_PASSWORD_HASH: "plain" }), /OWNER_PASSWORD_HASH/);
  assert.match(errorOf({ ...validEnv(), ATTACHMENT_MAX_BYTES: "-1" }), /ATTACHMENT_MAX_BYTES/);
  assert.match(errorOf({ ...validEnv(), PORT: "x" }), /PORT/);
  assert.match(errorOf({ ...validEnv(), CALL_TIMEOUT_MS: "0" }), /CALL_TIMEOUT_MS/);
  assert.equal(loadConfig({ ...validEnv(), UI_ORIGIN: "https://ui.example.com/path" }).uiOrigin, "https://ui.example.com");
});

// relay-plugin-host R1: the plugin settings.
function jsonEnv(more: Record<string, string> = {}): Record<string, string> {
  return { PUBLIC_URL: "https://relay.example.com", OWNER_PASSWORD_HASH: BCRYPT, ...more };
}

test("relay-plugin-host R1.S1: with no plugin setting, the store is chosen as before", () => {
  // relay-plugins-only: each store is now a bundled plugin.
  assert.equal(loadConfig(jsonEnv()).plugin.bundled, "json");
  assert.equal(loadConfig(jsonEnv()).store, "json");
  assert.equal(loadConfig(validEnv()).store, "temporal");
  assert.equal(loadConfig(validEnv()).plugin.bundled, "temporal");
  assert.equal(loadConfig(jsonEnv({ RELAY_STORE: "json" })).storeReason, "set");
});

test("relay-plugin-host R1.S2: RELAY_PLUGIN is a command with arguments, split as a shell does", () => {
  const config = loadConfig(jsonEnv({ RELAY_PLUGIN: `/usr/local/bin/memory --data "/data/my file.json" --name 'a b' c\\ d` }));
  assert.equal(config.store, "plugin");
  assert.equal(config.storeReason, "plugin");
  assert.deepEqual(config.plugin, {
    transport: "stdio",
    command: "/usr/local/bin/memory",
    args: ["--data", "/data/my file.json", "--name", "a b", "c d"],
    settings: {},
    from: "RELAY_PLUGIN",
  });
  assert.deepEqual(splitCommand("  a   b  "), ["a", "b"]);
  assert.deepEqual(splitCommand(`a "" b`), ["a", "", "b"]);
  assert.deepEqual(splitCommand("echo $HOME | x"), ["echo", "$HOME", "|", "x"], "no shell features");
  assert.match(errorOf(jsonEnv({ RELAY_PLUGIN: `memory "--data` })), /quote/);
});

test("relay-plugin-host R1.S3: RELAY_PLUGIN_URL with RELAY_PLUGIN_TOKEN is an HTTP plugin", () => {
  const config = loadConfig(jsonEnv({ RELAY_PLUGIN_URL: "http://plugin:7070/rpc", RELAY_PLUGIN_TOKEN: "tok-123" }));
  assert.equal(config.store, "plugin");
  assert.deepEqual(config.plugin, { transport: "http", url: "http://plugin:7070/rpc", token: "tok-123", settings: {}, from: "RELAY_PLUGIN_URL" });
  assert.match(errorOf(jsonEnv({ RELAY_PLUGIN_URL: "not a url" })), /RELAY_PLUGIN_URL/);
  assert.match(errorOf(jsonEnv({ RELAY_PLUGIN_URL: "ftp://x/rpc" })), /http or https/);
});

test("relay-plugin-host R1.S4: RELAY_PLUGIN_<NAME> passes as the setting <name>; the URL and the token do not", () => {
  const config = loadConfig(
    jsonEnv({ RELAY_PLUGIN_URL: "http://plugin:7070/rpc", RELAY_PLUGIN_TOKEN: "t", RELAY_PLUGIN_ADDRESS: "temporal:7233", RELAY_PLUGIN_API_KEY: "secret" }),
  );
  assert.deepEqual(config.plugin?.settings, { address: "temporal:7233", api_key: "secret" });
  const message = errorOf(jsonEnv({ RELAY_PLUGIN: "memory", RELAY_PLUGIN_9X: "hidden-value" }));
  assert.match(message, /RELAY_PLUGIN_9X/);
  assert.ok(!message.includes("hidden-value"));
});

test("relay-plugin-host R1.S5: settings that conflict stop the start, and the message holds no value", () => {
  const cases: Array<[Record<string, string>, RegExp]> = [
    [{ RELAY_PLUGIN: "memory --secret-arg", RELAY_PLUGIN_URL: "http://p:7070/rpc" }, /RELAY_PLUGIN or RELAY_PLUGIN_URL/],
    [{ RELAY_PLUGIN: "memory --secret-arg", RELAY_STORE: "json" }, /RELAY_STORE or RELAY_PLUGIN\b/],
    [{ RELAY_PLUGIN_URL: "http://p:7070/rpc", RELAY_STORE: "temporal" }, /RELAY_STORE or RELAY_PLUGIN_URL/],
    [{ RELAY_PLUGIN: "memory --secret-arg", RELAY_PLUGIN_TOKEN: "tok-secret" }, /RELAY_PLUGIN_TOKEN/],
    [{ RELAY_PLUGIN_TOKEN: "tok-secret" }, /RELAY_PLUGIN_TOKEN/],
  ];
  for (const [env, pattern] of cases) {
    const message = errorOf(jsonEnv(env));
    assert.match(message, pattern);
    for (const v of Object.values(env)) assert.ok(!message.includes(v), `the message holds ${v}`);
  }
});

test("relay-plugins-only R2.S1: the JSON default is the bundled plugin-json on RELAY_DATA_DIR, with DEPLOY_ID in its environment", () => {
  const env: Record<string, string> = { PUBLIC_URL: "https://relay.example.com", OWNER_PASSWORD_HASH: BCRYPT, RELAY_DATA_DIR: "/vol/relay", DEPLOY_ID: "prod" };
  const config = loadConfig(env);
  assert.equal(config.store, "json");
  assert.deepEqual(config.plugin, {
    transport: "stdio",
    command: "/usr/local/lib/relay/plugins/plugin-json",
    args: [],
    settings: { data_dir: "/vol/relay" },
    from: "RELAY_STORE",
    bundled: "json",
    secretSettings: [],
    env: { DEPLOY_ID: "prod" },
  });
  // RELAY_PLUGIN_DIR replaces the folder of the bundled plugins.
  assert.equal(loadConfig({ ...env, RELAY_PLUGIN_DIR: "/opt/p/" }).plugin.transport === "stdio" && (loadConfig({ ...env, RELAY_PLUGIN_DIR: "/opt/p/" }).plugin as { command: string }).command, "/opt/p/plugin-json");
});

test("relay-plugins-only R2.S2: RELAY_STORE=temporal maps the relay's settings to the bundled plugin-temporal", () => {
  const env: Record<string, string> = {
    ...validEnv(),
    RELAY_STORE: "temporal",
    TEMPORAL_NAMESPACE: "studio-relay",
    TEMPORAL_API_KEY: "key-123456",
    DEPLOY_ID: "loomis",
    TASK_QUEUE: "q1",
    BUCKET_ENDPOINT: "https://s3.example.com",
    BUCKET_NAME: "b",
    BUCKET_ACCESS_KEY: "ak-123456",
    BUCKET_SECRET_KEY: "sk-123456",
    BUCKET_REGION: "us-east-1",
  };
  const config = loadConfig(env);
  assert.equal(config.plugin.bundled, "temporal");
  assert.equal(config.plugin.from, "RELAY_STORE");
  assert.equal((config.plugin as { command: string }).command, "/usr/local/lib/relay/plugins/plugin-temporal");
  assert.deepEqual(config.plugin.settings, {
    address: "temporal.example.com:7233",
    namespace: "studio-relay",
    auth: "api-key",
    api_key: "key-123456",
    payload_keys: env.PAYLOAD_KEYS,
    deploy_id: "loomis",
    task_queue: "q1",
    bucket_endpoint: "https://s3.example.com",
    bucket_name: "b",
    bucket_access_key: "ak-123456",
    bucket_secret_key: "sk-123456",
    bucket_region: "us-east-1",
  });
  assert.deepEqual(config.plugin.secretSettings, ["api_key", "tls_key", "payload_keys", "bucket_access_key", "bucket_secret_key"]);
  // The codec keeps its keys, and the handoff its Temporal settings.
  assert.ok(config.payloadKeys);
  assert.equal(config.temporal?.namespace, "studio-relay");
  // With no bucket, plugin-temporal keeps its blobs in the data folder.
  const noBucket = loadConfig({ ...validEnv(), RELAY_DATA_DIR: "/data" });
  assert.equal(noBucket.plugin.bundled, "temporal");
  assert.equal(noBucket.plugin.settings.blob_dir, "/data/blobs");
  assert.equal(noBucket.plugin.settings.deploy_id, "default");
  assert.equal(noBucket.plugin.settings.task_queue, "relay-default");
});

test("relay-plugins-only R2.S5: RELAY_STORE with RELAY_PLUGIN stops with a message to set only one", () => {
  const message = errorOf({ ...validEnv(), RELAY_STORE: "json", RELAY_PLUGIN: "/bin/p" });
  assert.match(message, /Set RELAY_STORE or RELAY_PLUGIN, not both/);
});

test("relay-plugins-only: RELAY_PLUGIN_DIR is a relay setting, never a setting of another plugin", () => {
  const config = loadConfig({ PUBLIC_URL: "https://relay.example.com", OWNER_PASSWORD_HASH: BCRYPT, RELAY_PLUGIN: "/bin/p", RELAY_PLUGIN_DIR: "/opt/p", RELAY_PLUGIN_ADDRESS: "a:1" });
  assert.deepEqual(config.plugin.settings, { address: "a:1" });
});

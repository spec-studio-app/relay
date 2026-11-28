#!/usr/bin/env node
// The relay command.
//   relay            Run the relay (the same as `relay serve`).
//   relay pair-code  Make a new pairing code for a Mac.
//   relay keys       Print a new PAYLOAD_KEYS value.
//   relay password-hash  Read a password on stdin and print its bcrypt hash.
import bcrypt from "bcryptjs";
import { ConfigError, loadConfig } from "./config.js";
import { StartupError, newPairCodeIn, pairingText } from "./startupCommon.js";
import { serve } from "./serve.js";
import { openStore } from "./store/index.js";
import { PluginConfigMissingError } from "./store/plugin/pluginConfigStore.js";
import { consoleLogger } from "./log.js";

const USAGE = `Usage:
  relay [serve]     Run the relay.
  relay pair-code   Make a new pairing code for a Mac. The old code stops working.
  relay keys        Print a new PAYLOAD_KEYS value. Keep it: the relay needs the same keys at each start.
  relay password-hash
                    Read the owner password on stdin and print its bcrypt hash (OWNER_PASSWORD_HASH).
`;

function fail(error: unknown): never {
  const known = error instanceof ConfigError || error instanceof StartupError;
  process.stderr.write(`relay: ${known ? (error as Error).message : `The command failed (${(error as Error).name}).`}\n`);
  process.exit(1);
}

async function pairCode(): Promise<void> {
  const config = loadConfig(process.env);
  // The plugin store does a read, apply, write with the read version. A second
  // process of a bundled plugin is safe: plugin-temporal writes through
  // Temporal, and plugin-json locks each write. Another stdio plugin may hold
  // its storage.
  const stdioHint =
    "A plugin whose storage the running relay holds cannot take a second process: stop the relay, run the command, and start the relay again, or run the plugin as a sidecar (RELAY_PLUGIN_URL).";
  const stdioPlugin = config.plugin.transport === "stdio" && !config.plugin.bundled;
  let store: Awaited<ReturnType<typeof openStore>>;
  try {
    store = await openStore(config, { bucket: null, log: consoleLogger, handoff: false });
  } catch (error) {
    // A stdio plugin that the relay holds fails at its start, here.
    if (stdioPlugin && error instanceof StartupError) throw new StartupError(`${error.message} ${stdioHint}`);
    throw error;
  }
  let code: string;
  try {
    code = await newPairCodeIn(store.config);
  } catch (error) {
    void store.close().catch(() => undefined);
    if (error instanceof PluginConfigMissingError) throw new StartupError(error.message);
    throw new StartupError(
      config.plugin.bundled === "json"
        ? "The relay cannot make a pairing code. Run the command with the same RELAY_DATA_DIR and DEPLOY_ID as the relay, then try again."
        : stdioPlugin
          ? `The relay cannot make a pairing code. Run the command with the same RELAY_PLUGIN settings as the relay. ${stdioHint}`
          : "The relay cannot make a pairing code. Check that the relay runs with the same settings, then try again.",
    );
  }
  process.stdout.write(pairingText(config, code) + "\n");
  await store.close().catch(() => undefined);
  process.exit(0);
}

async function keys(): Promise<void> {
  // The codec (Temporal payloads) loads only for this command.
  const { newPayloadKeys } = await import("./codec.js");
  process.stdout.write(
    [
      "Set this value as PAYLOAD_KEYS, in a secret. Keep a copy: without the same keys, the relay cannot read its data.",
      "",
      `PAYLOAD_KEYS=${newPayloadKeys()}`,
      "",
    ].join("\n"),
  );
}

async function passwordHash(): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  const password = Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
  if (password.length === 0) {
    process.stderr.write("relay: Give the password on stdin.\n");
    process.exit(1);
  }
  process.stdout.write(bcrypt.hashSync(password, 12) + "\n");
}

const command = process.argv[2] ?? "serve";
try {
  switch (command) {
    case "serve":
      // HTTP listens before the store is open; a failure to open the store still stops the relay.
      await (await serve(loadConfig(process.env))).ready;
      break;
    case "pair-code":
      await pairCode();
      break;
    case "keys":
      await keys();
      break;
    case "password-hash":
      await passwordHash();
      break;
    case "help":
    case "--help":
    case "-h":
      process.stdout.write(USAGE);
      break;
    default:
      process.stderr.write(USAGE);
      process.exit(2);
  }
} catch (error) {
  fail(error);
}

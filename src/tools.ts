// The one place for the tool names, descriptions and input schemas.
// The agent on the Mac (`studio agent`) implements the same names and applies
// the defaults. The relay passes the arguments to the agent as given.
//
// Write each description in ASD-STE100 Simplified Technical English: short
// sentences (25 words or fewer), active voice, and the Spec Studio terms spec,
// stage, status and turn. A test checks this.
import { z } from "zod";

export interface ToolDefinition {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, z.ZodType>;
}

const repo = z
  .string()
  .min(1)
  .describe("The path of the repo on the Mac. Use a path that list_repos gives.");

const slug = z.string().min(1).describe("The slug of the spec. Use a slug that list_specs gives.");

/** One reference of make_spec: an outside source of the new spec. */
const reference = z.object({
  link: z.string().url().describe("The link of the source. It must start with http:// or https://."),
  title: z.string().max(200).optional().describe("A short title, for example VEN-412."),
  description: z.string().max(2000).optional().describe("Why the source matters to the spec."),
  status: z.string().max(100).optional().describe("The status of the source, as free text, for example source or in progress."),
});

/** The slug of the tools that also go to a chat. No slug with only a repo means the bench of the repo of an older app. */
const specOrBench = z
  .string()
  .min(1)
  .optional()
  .describe("The slug of the spec. Use a slug that list_specs gives. Give no slug with a chat.");

/** The old bench argument: the alias of chat, also for the view, area and Workspace entries of an older app. */
const bench = z
  .string()
  .min(1)
  .max(250)
  .optional()
  .describe(
    "An alias of chat. A chat address or title, or the name of a view, area or Workspace entry of an older Spec Studio, as list_benches gives it. " +
      'When two entries have the name, give the kind first, for example "view vendgogh".',
  );

/** The chat argument: a chat by its address or its title. */
const chat = z
  .string()
  .min(1)
  .max(250)
  .optional()
  .describe(
    "The address or the title of a chat, as list_chats gives it. Give it in place of the repo, with no slug. " +
      "When two chats have the title, give the address. bench is an old name of this argument.",
  );

export const TOOLS: ToolDefinition[] = [
  {
    name: "list_repos",
    title: "List the repos",
    description:
      "List the repos in Spec Studio, in sidebar order. Each repo shows its path on the Mac. Use the path as the repo argument of the other tools. " +
      "Each repo also shows its bench: open or closed, its turn, and whether Claude AI can message the bench. " +
      "When the Mac is offline, the list comes from the last connection of the Mac, and the result gives its time. " +
      "Each bench then shows the time of its last state. " +
      "Each repo also shows its area. " +
      "The area filter needs the Mac online: when the Mac is offline, the list shows all repos and says so.",
    inputSchema: {
      area: z.string().min(1).optional().describe("Show only the repos of this area. Give the name of the area."),
      archived: z.boolean().optional().describe("Also show archived repos, marked archived."),
    },
  },
  {
    name: "list_specs",
    title: "List the specs",
    description:
      "List the open specs of Spec Studio. Each spec shows its title, slug, mode, stage, status, note and turn. " +
      "The list also shows whether the spec needs the user. " +
      "When Spec Studio does not run, the turn comes from the state in the backend, and the result says so. " +
      "Each spec also shows the area of its repo and its collections (a spec can be in many). " +
      "When the Mac is offline, the list comes from the relay. Each spec then shows the time of its last sync. " +
      "The relay has no areas and no collections, so an offline list shows all specs and says that the filter needs the Mac online. " +
      "A list shows no spec of an archived repo, unless you set archived to true. A paused spec shows its pause. " +
      "A spec with references shows them: the outside sources of the spec, each with its title, link and status.",
    inputSchema: {
      repo: repo.optional().describe("Show only the specs of this repo. Give the path of the repo on the Mac."),
      all: z.boolean().optional().describe("Also show the specs that are merged or closed."),
      area: z.string().min(1).optional().describe("Show only the specs of the repos of this area. Give the name of the area."),
      collection: z
        .string()
        .min(1)
        .optional()
        .describe("Show only the specs of this collection. Give the name of the collection."),
      archived: z.boolean().optional().describe("Also show the specs of archived repos, marked archived."),
    },
  },
  {
    name: "list_collections",
    title: "List the collections",
    description:
      "List the collections of Spec Studio. A collection is a set of specs from any repo and any area, open or shipped. " +
      "A spec can be in many collections. " +
      "Each collection shows its color, its description, its link and its progress (the merged specs of all its specs). " +
      "A list shows no archived collection, unless you set archived to true. " +
      "This tool fails at once when the Mac is offline.",
    inputSchema: {
      archived: z.boolean().optional().describe("Also show archived collections, marked archived."),
    },
  },
  {
    name: "read_spec",
    title: "Read a spec",
    description:
      "Read one spec. The result shows the state of the spec: its stage, status, note, mode and PRs. " +
      "It also shows the turn of the spec and whether the spec needs the user. " +
      "It also shows spec.md, plan.md when it exists, and the last 20 events of the activity. " +
      "It also shows the references of the spec: the outside sources, each with its title, status and link. " +
      "When the Mac is offline, the result comes from the relay and shows the time of the last sync. " +
      "Then spec.md and plan.md are not available. " +
      "When the user paused the spec, the result says that the spec is paused, with the reason and the time. " +
      "When the user archived the repo of the spec, the result says that the repo is archived.",
    inputSchema: { repo, slug },
  },
  {
    name: "make_spec",
    title: "Make a spec",
    description:
      "Make a new spec in a repo with a title and a brief. The brief goes into spec.md. " +
      "Give collections to put the new spec into those collections. " +
      "Give references to record the sources of the spec, for example the artifact or the Slack thread that it comes from. " +
      "The mode is autopilot or guided. Remote Control is on when you do not give a value. " +
      "Set start to true to start the session of the spec at once. " +
      "The result gives the repo, the slug and the folder of the new spec. " +
      "This tool fails at once when the Mac is offline.",
    inputSchema: {
      repo,
      title: z.string().min(1).describe("The title of the spec."),
      brief: z.string().min(1).describe("The brief of the spec. It goes into spec.md."),
      mode: z
        .enum(["autopilot", "guided"])
        .optional()
        .describe("The mode of the spec. Autopilot is the default."),
      remote_control: z
        .boolean()
        .optional()
        .describe("Turn Remote Control on or off for the session of the spec. On is the default."),
      start: z.boolean().optional().describe("Start the session of the spec at once. Off is the default."),
      collections: z
        .array(z.string().min(1))
        .optional()
        .describe("The names of collections. The new spec goes into each. Use names that list_collections gives."),
      references: z
        .array(reference)
        .max(20)
        .optional()
        .describe("The outside sources of the spec. An older Spec Studio ignores them."),
    },
  },
  {
    name: "start_spec",
    title: "Start a spec",
    description:
      "Start the session of an open spec. Spec Studio opens when it does not run. " +
      "When the session of the spec runs, no second session starts, and the result says so. " +
      "This tool fails at once when the Mac is offline.",
    inputSchema: { repo, slug },
  },
  {
    name: "set_reference",
    title: "Set a reference of a spec",
    description:
      "Add, change or remove one reference of a spec. A reference is an outside source of the spec: a ticket, a thread, an artifact, a doc or a PR. " +
      "Spec Studio shows the references and opens their links. It never reads the source. " +
      "Give no reference to add one: then give its link, and a title, a description and a status if you have them. " +
      "Give the reference (its title or its link) and the fields to change it. An empty text clears a field. " +
      "Give the reference and remove true to remove it. " +
      "The status is free text, for example in progress or done. A merged spec keeps its references, and they can still change. " +
      "This tool fails at once when the Mac is offline.",
    inputSchema: {
      repo,
      slug,
      reference: z
        .string()
        .min(1)
        .optional()
        .describe("The reference to change or remove: its title or its link. Give none to add a reference."),
      link: z.string().url().optional().describe("The link of the reference. It must start with http:// or https://."),
      title: z.string().max(200).optional().describe("The title of the reference."),
      description: z.string().max(2000).optional().describe("The description of the reference: why it matters to the spec."),
      status: z.string().max(100).optional().describe("The status of the reference, as free text."),
      remove: z.boolean().optional().describe("Remove the reference. Give the reference too."),
    },
  },
];

/** The start of the answer of an older agent that does not know list_collections. */
export const UNKNOWN_LIST_COLLECTIONS_PREFIX = 'The tool "list_collections" does not exist';
export const UPDATE_FOR_COLLECTIONS_TEXT = "Update Spec Studio on the Mac to list collections.";

/** The start of the answer of an older agent that does not know set_reference. */
export const UNKNOWN_SET_REFERENCE_PREFIX = 'The tool "set_reference" does not exist';
export const UPDATE_FOR_REFERENCES_TEXT = "Update Spec Studio on the Mac to set references.";
export const REFERENCES_NOT_ADDED_TEXT =
  "The references were not added: Spec Studio on the Mac does not know references. Update Spec Studio on the Mac to set references.";

/**
 * True when make_spec had references and the answer does not name one: an older Spec Studio
 * ignores the argument. A newer one answers "Added reference …" or "The reference … was not added".
 */
export function referencesDropped(args: Record<string, unknown>, result: { ok: boolean; text: string }): boolean {
  const references = args.references;
  if (!Array.isArray(references) || references.length === 0 || !result.ok) return false;
  // Only the start of a line: the first line repeats the spec title, which can hold the same words.
  return !result.text
    .split("\n")
    .some((line) => line.startsWith("Added reference ") || line.startsWith("The reference "));
}

export const TOOL_NAMES = TOOLS.map((tool) => tool.name);

/**
 * The tools that the relay answers itself, from its store, with the Mac online
 * or offline. The relay registers them only when it has a store.
 */
export const LOCAL_TOOLS: ToolDefinition[] = [
  {
    name: "send_message",
    title: "Send a message to a spec or a chat",
    description:
      "Send a message to the session of a spec, or to a chat. " +
      "Give the repo and the slug for a spec. " +
      "A chat is a session with no spec. " +
      "Give the address or the title of a chat as the chat argument. list_chats gives them. " +
      "A chat needs no switch in Settings. " +
      "The bench argument is an old name of the chat argument. " +
      "The relay keeps the message until the Mac takes it. " +
      "Spec Studio then types the message into the terminal at a safe point. " +
      "An older Spec Studio had a bench for each repo in place of chats: give only the repo for it. " +
      "The user must let Claude AI message that bench in Settings, Remote Relay. " +
      "The result gives the sequence number of the message at once, also when the Mac is offline. " +
      "A message does not answer a question or a permission prompt of the session. " +
      "A paused spec keeps the message in its inbox until the user resumes the spec. The result then says that the spec is paused. " +
      "When the user archived the repo of the spec, the message still goes into the inbox, and the result says that the repo is archived.",
    inputSchema: {
      repo: repo.optional().describe("The path of the repo on the Mac. Use a path that list_repos gives. Give no repo with a chat."),
      slug: specOrBench,
      chat,
      bench,
      text: z.string().min(1).max(20_000).describe("The text of the message, in Markdown."),
      replyTo: z.string().min(1).optional().describe("The ID of the message that this message answers."),
      attachments: z
        .array(z.string().min(1))
        .max(10)
        .optional()
        .describe("The object keys of files that upload_attachment gave for this spec or chat."),
    },
  },
  {
    name: "read_messages",
    title: "Read the messages from specs and chats",
    description:
      "Read the messages that the sessions of specs and the chats sent with studio message. " +
      "With a repo and a slug, the result gives the messages of that spec after the cursor, with the stage of the spec. " +
      "With a chat argument, the result gives the messages of that chat after the cursor. " +
      "With only a repo, the result gives the messages of the bench of that repo of an older Spec Studio. " +
      "Keep the cursor of the result and give it as after in the next call. " +
      "With no repo, no slug and no chat, the result gives the unread messages of all specs and all chats. " +
      "A message from a chat shows bench true, its title as name, its kind, and its address as chat. " +
      "Give that address to answer the chat. " +
      "A message from the bench of a repo of an older Spec Studio shows its repo and bench true. " +
      "A message from the user is the user's answer in the terminal of the spec, which Spec Studio copied. " +
      "For a spec, the result also gives its latest status change (stage, status, note and time) and its turn. " +
      "When the spec changed after the last message, the result says so in stale: then use read_spec. " +
      "When no message is there, the call waits up to 20 seconds for a new message.",
    inputSchema: {
      repo: repo
        .optional()
        .describe("The path of the repo on the Mac. Give it with the slug for a spec. Give no repo with a chat."),
      slug: specOrBench,
      chat,
      bench,
      after: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe("The cursor: the sequence number of the last message that you read. Use it with a repo or a chat."),
    },
  },
  {
    name: "upload_attachment",
    title: "Upload an attachment",
    description:
      "Upload a file for a message to a spec or to a chat. Give the contents as base64. " +
      "Give the repo and the slug for a spec. " +
      "Give the chat argument for a chat. list_chats gives the chats. " +
      "The result gives the object key of the file. Give the object key in the attachments of send_message. " +
      "The relay refuses a file above its size limit, and the result gives the limit. " +
      "Attachments of a message for Claude AI show a link that works for 15 minutes.",
    inputSchema: {
      repo: repo.optional().describe("The path of the repo on the Mac. Use a path that list_repos gives. Give no repo with a chat."),
      slug: specOrBench,
      chat,
      bench,
      filename: z.string().min(1).max(200).describe("The name of the file, for example screenshot.png."),
      contentType: z.string().min(1).max(200).describe("The media type of the file, for example image/png."),
      base64: z.string().min(1).describe("The contents of the file, in base64."),
    },
  },
  {
    name: "list_chats",
    title: "List the chats",
    description:
      "List the chats that the Mac reported. A chat is a session with no spec. " +
      "Each chat shows its title, its address, the repos that it touched, and the number of repos in its reach. " +
      "Each chat also shows whether it is open, its state (its turn), and whether Claude AI can message it. " +
      "Give the address or the title as the chat argument of send_message, read_messages and upload_attachment. " +
      "An older Spec Studio reports no chat.",
    inputSchema: {},
  },
  {
    name: "list_benches",
    title: "List the view, area and Workspace entries of an older Spec Studio",
    description:
      "An older name of list_chats, for a Spec Studio that reports view, area and Workspace entries in place of chats. " +
      "Each entry shows its name, its kind (view, area or workspace) and the number of repos in its reach. " +
      "Each entry also shows whether it is open, its turn, and whether Claude AI can message it. " +
      "Give the name as the chat argument of send_message, read_messages and upload_attachment. " +
      "A current Spec Studio reports chats: use list_chats.",
    inputSchema: {},
  },
];

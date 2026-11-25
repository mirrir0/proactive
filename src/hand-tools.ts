/**
 * `exec`: run a command on the hand this task's files are on.
 *
 * The library's built-in `bash` takes a shell *string*, and a hand refuses those — it runs argv,
 * and a string that reached it would be a policy decision the brain made on the machine's behalf.
 * So the one tool a hand needs that the library does not have is this: argv, straight through the
 * conversation's environment, which is the hand.
 */

import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { arr, num, obj, opt, str } from "@earendil-works/pi-schema";

export const execTool: ToolRegistration = defineTool({
	name: "exec",
	description: [
		"Run a command on the hand this task's files are on, and read what it printed.",
		"argv form: the first element is the program, the rest are its arguments, unparsed. There is no shell unless the hand granted one, so `&&`, pipes, globs and redirection are not interpreted — write the command the way a program receives it.",
		"The hand's own policy decides what may run and what may be touched; a refusal names the policy that refused it.",
	].join("\n"),
	parameters: obj({
		argv: arr(str(), { description: 'The program and its arguments, e.g. ["rg", "TODO", "src"].' }),
		cwd: opt(str({ description: "Working directory, relative to the hand's roots. Defaults to the root." })),
		timeout_ms: opt(num({ description: "Give up after this many milliseconds. The hand clamps it to its own maximum." })),
	}),
	execute: async (args, api, context) => {
		const env = api.env;
		if (env === undefined) {
			return {
				output: [{ type: "text", text: "this task has no hand, so there is nothing to run on" }],
				details: { exitCode: null, code: "no-hand" },
				isError: true,
			};
		}
		const result = await env.exec(
			args.argv,
			{
				...(args.cwd === undefined ? {} : { cwd: args.cwd }),
				...(args.timeout_ms === undefined ? {} : { timeout: args.timeout_ms }),
				// Streamed as it arrives, so a long build is visible rather than one silent wait.
				onOutput: (text) => api.output(text),
			},
			context,
		);
		if (!result.ok) {
			return {
				output: [{ type: "text", text: `could not run ${args.argv[0] ?? "the command"}: ${result.error.message}` }],
				details: { exitCode: null, code: result.error.code },
				isError: true,
			};
		}
		const { exitCode } = result.value;
		// A nonzero exit still carries its output, which is how a failing test run is read.
		return { details: { exitCode, code: "" }, ...(exitCode === 0 ? {} : { isError: true }) };
	},
});

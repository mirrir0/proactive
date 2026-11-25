/**
 * What a command may do before it runs on a hand: the brain-side seam for validation and filters.
 *
 * The hand enforces what the machine allows — its executable allowlist, its roots, its sandbox,
 * its network policy. This is the other half and a different job: a rule about *this task*
 * rather than this machine, refused in a sentence a model can read and act on. A gate can only
 * narrow. One that refused something the hand allows is the point; one that allowed something
 * the hand refuses would change nothing, which is why nothing here is a security boundary.
 *
 * The filters are values so a deployment composes them, and so a test asserts a verdict without
 * a socket, a hand or a process.
 */

/** What a filter sees. A hand never takes a shell string, so this is always argv. */
export interface CommandCall {
	readonly argv: readonly string[];
}

export type CommandVerdict = { kind: "allow" } | { kind: "block"; reason: string };

export interface CommandFilter {
	/** Named so a refusal says who refused it, which is what makes a blocked call debuggable. */
	readonly name: string;
	/** `undefined` or `allow` passes to the next filter; the first `block` decides. */
	check(call: CommandCall): CommandVerdict | undefined;
}

/** The filters a task's commands pass, in order. No filters allows everything the hand allows. */
export class CommandGate {
	private readonly filters: readonly CommandFilter[];

	constructor(filters: readonly CommandFilter[] = []) {
		this.filters = filters;
	}

	check(call: CommandCall): CommandVerdict {
		for (const filter of this.filters) {
			const verdict = filter.check(call);
			if (verdict?.kind === "block") return { kind: "block", reason: `${filter.name}: ${verdict.reason}` };
		}
		return { kind: "allow" };
	}
}

/** The program a hand would run, as a person names it: `./node_modules/.bin/tsc` is `tsc`. */
function programOf(argv: readonly string[]): string {
	const first = argv[0] ?? "";
	const slash = first.lastIndexOf("/");
	return slash === -1 ? first : first.slice(slash + 1);
}

/**
 * Refuse an executable by name, however much the machine allows: a task that may not use `rm`
 * may not use it even on a hand whose operator allowlisted it.
 */
export function denyExecutables(names: readonly string[]): CommandFilter {
	const denied = new Set(names);
	return {
		name: "deny-executables",
		check(call) {
			const program = programOf(call.argv);
			if (!denied.has(program)) return undefined;
			return { kind: "block", reason: `this task may not run \`${program}\`` };
		},
	};
}

/**
 * Refuse an argv that carries any of these, for the shapes a program name cannot catch:
 * `git push`, `--force`, a deploy script's argument. A string matches as a substring of any
 * argument; a RegExp tests the arguments joined by a space.
 */
export function denyArguments(patterns: readonly (string | RegExp)[]): CommandFilter {
	return {
		name: "deny-arguments",
		check(call) {
			const joined = call.argv.join(" ");
			for (const pattern of patterns) {
				const hit = typeof pattern === "string" ? joined.includes(pattern) : pattern.test(joined);
				if (!hit) continue;
				const shown = typeof pattern === "string" ? pattern : pattern.source;
				return { kind: "block", reason: `this task may not run a command containing \`${shown}\`` };
			}
			return undefined;
		},
	};
}

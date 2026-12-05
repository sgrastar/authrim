/**
 * Filters that take several values (any of them matches): the list endpoints read a repeated
 * parameter (`action=a&action=b`), and also `action=a,b`. The console sends the repeated form.
 */

/** The API refuses more values than this in one filter. */
export const MAX_FILTER_VALUES = 20;

/** Adds one `name=value` pair per value; nothing for none. */
export function appendValues(
	params: URLSearchParams,
	name: string,
	values: readonly string[] | undefined
): void {
	for (const value of values ?? []) if (value) params.append(name, value);
}

/** The values of a filter as a list endpoint reads them (repeated and comma-separated, no blanks, no repeats). */
export function readValues(params: URLSearchParams, name: string): string[] {
	const out: string[] = [];
	for (const raw of params.getAll(name))
		for (const part of raw.split(',')) {
			const value = part.trim();
			if (value && !out.includes(value)) out.push(value);
		}
	return out;
}

/**
 * What a save bar says it saves: the feature and, where the thing being edited has a name of
 * its own (a profile, a theme, a preset), that name. The bar shows the feature on one line
 * and the name on the next; a page with one set of settings and nothing to name gives the
 * feature alone.
 */
export interface SaveSubject {
	feature: string;
	name?: string;
}

export function saveSubject(feature: string, name?: string | null): SaveSubject {
	const own = name?.trim();
	return own ? { feature, name: own } : { feature };
}

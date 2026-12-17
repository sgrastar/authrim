/**
 * The name a sign-up is made with.
 *
 * A sign-up route takes the name as itself (`name`, or `display_name` on Direct Auth). A form built
 * on the Identity Schema's built-in `display_name` attribute may send it among the custom fields
 * instead: it is the same name (the neutral alias of the standard `name` claim), and is taken as
 * the route's name when the route has none. The attribute itself is kept as any other the
 * sign-up's screen or registration list asks for.
 */
/** An attribute key as a part names it (case and `field.canonical.` apart), as it is resolved. */
function attributeKey(fieldKey: string): string {
  const normalized = fieldKey.trim().toLowerCase();
  return normalized.startsWith('field.canonical.')
    ? normalized.slice('field.canonical.'.length)
    : normalized;
}

export function submittedSignUpName(name: unknown, customFields: unknown): string | undefined {
  if (typeof name === 'string' && name.trim()) return name;
  if (!customFields || typeof customFields !== 'object' || Array.isArray(customFields)) {
    return undefined;
  }
  for (const [key, value] of Object.entries(customFields as Record<string, unknown>)) {
    if (attributeKey(key) === 'display_name' && typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }
  return undefined;
}

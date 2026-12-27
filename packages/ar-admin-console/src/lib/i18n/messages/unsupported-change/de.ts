import type { jaUnsupportedChange } from './ja';

export const deUnsupportedChange: { [K in keyof typeof jaUnsupportedChange]: string } = {
	'unsupportedChange.humanVerification':
		'Es wurde nichts gespeichert. Die Einstellungen des Bot-Schutzes können in dieser Umgebung nicht geändert werden. Setzen Sie sie auf die vorherigen Werte zurück und speichern Sie erneut.',
	'unsupportedChange.userCustomFields':
		'Es wurde nichts gespeichert. Benutzerdefinierte Attribute von Benutzern können in dieser Umgebung nicht gespeichert werden. Solange der Mandant aktive benutzerdefinierte Attribute hat, können auch die übrigen Angaben seiner Benutzer nicht bearbeitet werden.',
	'unsupportedChange.userEmail':
		'Es wurde nichts gespeichert. Die E-Mail-Adresse eines vorhandenen Benutzers kann in dieser Umgebung nicht geändert werden. Setzen Sie sie auf den vorherigen Wert zurück und speichern Sie erneut.',
	'unsupportedChange.userType':
		'Es wurde nichts gespeichert. Der Typ eines Benutzers kann in dieser Umgebung weder gewählt noch geändert werden.'
};

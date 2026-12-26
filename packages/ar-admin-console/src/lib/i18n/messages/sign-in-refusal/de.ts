import type { jaSignInRefusal } from './ja';

const GENERAL =
	'Diese Änderung wurde nicht übernommen. Danach könnte sich niemand mehr beim Mandanten anmelden, auch keine Administratoren.';

export const deSignInRefusal: { [K in keyof typeof jaSignInRefusal]: string } = {
	'signInStop.general': GENERAL,
	'signInStop.unchecked':
		'Diese Änderung wurde nicht übernommen, weil nicht geprüft werden konnte, ob die Anmeldung danach noch möglich ist. Bitte versuchen Sie es erneut. Wenn das weiter passiert, wenden Sie sich an die Betreiber dieser Umgebung.',
	'signInStop.passkeyOff': `${GENERAL} Passkeys müssen für die Anmeldung und die erneute Anmeldung eingeschaltet bleiben.`,
	'signInStop.settingsInvalid': `${GENERAL} Die Einstellungen der Anmeldemethoden würden fehlen oder wären ungültig.`,
	'signInStop.unsupportedMethod': `${GENERAL} Eine Anmeldemethode, die diese Umgebung nicht unterstützt, wäre eingeschaltet, zum Beispiel eine Authenticator-App, ein Verzeichnispasswort oder die Gastanmeldung.`,
	'signInStop.externalProvider': `${GENERAL} Ein externer Anbieter wäre eingeschaltet, aber diese Umgebung hat keine Verbindung zu externen Anbietern. Wer die Umgebung betreibt, richtet sie ein.`,
	'signInStop.humanVerification': `${GENERAL} Für die Anmeldung, die Registrierung oder die erneute Anmeldung wäre der Bot-Schutz nötig, den diese Umgebung nicht unterstützt.`,
	'signInStop.flowsOff': `${GENERAL} Die Funktion, die den Serviceablauf für die Anmeldung ausführt, wäre ausgeschaltet.`,
	'signInStop.liteMode': `${GENERAL} Die Lite-Anmeldeoberfläche würde verwendet, die diese Umgebung nicht unterstützt.`,
	'signInStop.registration': `${GENERAL} Bei prompt=create würde die Registrierungsseite geöffnet, aber diese Umgebung unterstützt keine Registrierung.`,
	'signInStop.refreshToken': `${GENERAL} Refresh-Tokens wären länger gültig, als diese Umgebung sie aufbewahren kann (400 Tage), oder würden unbegrenzt erneuert.`,
	'signInStop.par': `${GENERAL} PAR wäre erforderlich (auch FAPI 2.0 verlangt es), aber die Anmeldung in dieser Umgebung unterstützt es nicht.`,
	'signInStop.pageAddress': `${GENERAL} Für die Anmeldeseite wäre eine Adresse eingestellt, die nicht die dieser Umgebung ist.`,
	'signInStop.flowUnsupported': `${GENERAL} Der Serviceablauf für die Anmeldung hätte Schritte, die diese Umgebung nicht ausführen kann, oder keinen nutzbaren Anmeldebildschirm.`,
	'signInStop.flowMissing': `${GENERAL} Es gäbe keinen veröffentlichten Serviceablauf für die Anmeldung.`,
	'signInStop.appUnavailable': `${GENERAL} Die App, die die Anmeldeseite verwendet (login-ui), würde fehlen, wäre deaktiviert oder nicht nutzbar eingerichtet.`,
	'signInStop.appChannel': `${GENERAL} Die App, die die Anmeldeseite verwendet (login-ui), könnte nicht mehr im Browser verwendet werden.`,
	'signInStop.appOrigin': `${GENERAL} Die App, die die Anmeldeseite verwendet (login-ui), würde die Adresse der Anmeldeseite nicht mehr zulassen.`,
	'signInStop.mapping': `${GENERAL} Etwas, das die Zuordnung der Attribute einer App braucht (zum Beispiel der Zuordnungssatz, die Ausgabequelle oder ein Salt), würde fehlen oder wäre nicht nutzbar.`
};

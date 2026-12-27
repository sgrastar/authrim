import type { jaSignInRefusal } from './ja';

const GENERAL =
	'لم يُطبَّق هذا التغيير. فبعده لن يتمكن أحد من تسجيل الدخول إلى المستأجر، بمن في ذلك المسؤولون.';

export const arSignInRefusal: { [K in keyof typeof jaSignInRefusal]: string } = {
	'signInStop.general': GENERAL,
	'signInStop.unchecked':
		'لم يُطبَّق هذا التغيير لأنه تعذّر التحقق من إمكانية تسجيل الدخول بعده. يُرجى المحاولة مرة أخرى. إذا تكرر ذلك، فتواصل مع الجهة التي تدير هذه البيئة.',
	'signInStop.passkeyOff': `${GENERAL} يجب أن تبقى مفاتيح المرور مفعّلة لتسجيل الدخول ولإعادة المصادقة معًا.`,
	'signInStop.settingsInvalid': `${GENERAL} ستصبح إعدادات طرق تسجيل الدخول مفقودة أو غير صالحة.`,
	'signInStop.unsupportedMethod': `${GENERAL} ستُفعَّل طريقة تسجيل دخول لا تدعمها هذه البيئة، مثل تطبيق المصادقة أو كلمة مرور الدليل أو دخول الضيف.`,
	'signInStop.externalProvider': `${GENERAL} سيُفعَّل موفّر خارجي، لكن هذه البيئة لا تملك اتصالًا بالموفّرين الخارجيين. يُعدّه من يشغّل البيئة.`,
	'signInStop.humanVerification': `${GENERAL} ستصبح الحماية من الروبوتات مطلوبة لتسجيل الدخول أو للتسجيل أو لإعادة المصادقة، وهذه البيئة لا تدعمها.`,
	'signInStop.flowsOff': `${GENERAL} ستتوقف الميزة التي تشغّل مسار الخدمة لتسجيل الدخول.`,
	'signInStop.liteMode': `${GENERAL} ستُستخدم واجهة تسجيل الدخول الخفيفة، وهذه البيئة لا تدعمها.`,
	'signInStop.registration': `${GENERAL} ستُفتح صفحة التسجيل عند prompt=create، وهذه البيئة لا تدعم إنشاء الحسابات.`,
	'signInStop.refreshToken': `${GENERAL} ستتجاوز صلاحية رموز التحديث المدة التي يمكن لهذه البيئة الاحتفاظ بها (400 يوم)، أو ستُجدَّد بلا حد.`,
	'signInStop.par': `${GENERAL} سيصبح PAR مطلوبًا (ويشترطه تطبيق FAPI 2.0 أيضًا)، وتسجيل الدخول في هذه البيئة لا يدعمه.`,
	'signInStop.pageAddress': `${GENERAL} سيُضبط لصفحة تسجيل الدخول عنوان غير عنوان هذه البيئة.`,
	'signInStop.flowUnsupported': `${GENERAL} سيحتوي مسار الخدمة لتسجيل الدخول على خطوات لا يمكن لهذه البيئة تشغيلها، أو لن تكون له شاشة تسجيل دخول صالحة للاستخدام.`,
	'signInStop.flowMissing': `${GENERAL} لن يكون هناك مسار خدمة منشور لتسجيل الدخول.`,
	'signInStop.appUnavailable': `${GENERAL} سيصبح التطبيق الذي تستخدمه صفحة تسجيل الدخول (login-ui) مفقودًا أو معطّلًا أو مضبوطًا على نحو لا يعمل.`,
	'signInStop.appChannel': `${GENERAL} لن يعود ممكنًا استخدام التطبيق الذي تستخدمه صفحة تسجيل الدخول (login-ui) من المتصفح.`,
	'signInStop.appOrigin': `${GENERAL} لن يسمح التطبيق الذي تستخدمه صفحة تسجيل الدخول (login-ui) بعنوان صفحة تسجيل الدخول.`,
	'signInStop.mapping': `${GENERAL} سيكون شيء يحتاج إليه تعيين السمات لأحد التطبيقات (مثل مجموعة التعيين أو مصدر الإخراج أو قيمة الملح) مفقودًا أو غير صالح للاستخدام.`
};

import type { jaPlatformScale } from './ja';

export const arPlatformScale: Record<keyof typeof jaPlatformScale, string> = {
	'psc.readOnly': 'هذه الصفحة للقراءة فقط: ليست لديك صلاحية تغيير هذه الإعدادات.',
	'psc.loading': 'جارٍ التحميل',
	'psc.loadFailed': 'تعذّر التحميل',
	'psc.retry': 'إعادة المحاولة',
	'psc.current': 'عدد الأجزاء الحالي',
	'psc.unknown': 'غير معروف',
	'psc.source': 'مصدر القيمة',
	'psc.source.kv': 'مضبوط هنا (وحدة التحكم أو الواجهة البرمجية)',
	'psc.source.env': 'متغيّر البيئة',
	'psc.source.default': 'القيمة الافتراضية',
	'psc.field': 'عدد الأجزاء: {name}',
	'psc.save': 'حفظ',
	'psc.save.title': 'هل تريد تغيير عدد أجزاء {name} إلى {count}؟',
	'psc.reset': 'حذف الإعداد المحفوظ',
	'psc.reset.title': 'هل تريد حذف إعداد أجزاء الإلغاء؟',
	'psc.reset.body':
		'يحذف الإعداد المحفوظ مع سجل الأجيال السابقة، ثم يعود إلى متغيّر البيئة أو القيمة الافتراضية. قد يفشل التحقق من الإلغاء للرموز الصادرة بعدد أجزاء غير افتراضي حتى تنتهي صلاحيتها.',
	'psc.code.title': 'رموز التفويض',
	'psc.code.about': 'لا يمكن حفظ إلا العدد نفسه المستخدم في تجزئة رموز التحديث.',
	'psc.code.confirm':
		'يسري التغيير خلال نحو 10 ثوانٍ. قد يتعذّر استبدال الرموز الصادرة خلال هذه المدة، وكذلك الرموز المحفوظة في الأجزاء المحذوفة عند تقليل العدد.',
	'psc.session.title': 'الجلسات',
	'psc.session.about':
		'لا يستخدم الخادم الحالي هذا العدد لتوزيع الجلسات؛ إعدادات أجزاء المناطق هي التي تحدد موضعها.',
	'psc.session.confirm':
		'تُحفظ القيمة، لكن الخادم الحالي لا يستخدمها لتوزيع الجلسات، فلا يتغير موضع الجلسات الحالية أو الجديدة.',
	'psc.challenge.title': 'التحديات',
	'psc.challenge.about': 'موضع حفظ البيانات المؤقتة لعمليات تسجيل الدخول والموافقة الجارية.',
	'psc.challenge.confirm':
		'يسري التغيير خلال نحو 10 ثوانٍ. يُحسب الجزء من العدد الحالي، لذا قد لا يُعثر على عمليات تسجيل الدخول والموافقة الجارية ويلزم بدؤها من جديد.',
	'psc.revocation.title': 'إلغاء الرموز',
	'psc.revocation.about':
		'يُوزَّع إلغاء رموز الوصول الجديدة حسب إعدادات أجزاء المناطق، أما هذا العدد فلمعرّفات الرموز بالصيغة السابقة.',
	'psc.revocation.confirm':
		'يُنشأ جيل جديد. تُسجَّل الأجيال السابقة ويستمر التحقق من الرموز الصادرة وفق جيلها (يُحتفظ بعدد محدود من الأجيال).',
	'psc.toast.saved': 'تم حفظ عدد أجزاء {name}',
	'psc.toast.reset': 'تم حذف الإعداد المحفوظ. قد يستغرق ظهور ذلك نحو 10 ثوانٍ',
	'psc.err.forbidden': 'ليست لديك صلاحية لهذا الإجراء',
	'psc.err.paused': 'التغييرات متوقفة أثناء تحديث البيئة. أعد المحاولة بعد قليل',
	'psc.err.mustMatch': 'استخدم العدد نفسه المستخدم في تجزئة رموز التحديث ({count})',
	'psc.err.generic': 'تعذّر إجراء التغيير',
	'psc.generation': 'الجيل',
	'psc.region.title': 'أجزاء المناطق (هذا المستأجر، للقراءة فقط)',
	'psc.region.total': 'إجمالي الأجزاء',
	'psc.region.previous': 'الأجيال السابقة المحتفظ بها',
	'psc.region.updated': 'آخر تحديث',
	'psc.region.updatedBy': 'حدّثه',
	'psc.region.errors': 'في الإعداد أخطاء',
	'psc.region.warnings': 'تحذيرات بشأن الإعداد',
	'psc.region.col.region': 'المنطقة',
	'psc.region.col.range': 'أرقام الأجزاء',
	'psc.region.col.shards': 'الأجزاء',
	'psc.region.col.share': 'النسبة',
	'psc.refresh.title': 'رموز التحديث (هذا المستأجر، للقراءة فقط)',
	'psc.refresh.previous': 'جيل سابق {generation}',
	'psc.refresh.shards': '{count} أجزاء',
	'psc.refresh.stats': 'الرموز لكل جيل',
	'psc.refresh.statsFailed': 'تعذّر تحميل أعداد الرموز',
	'psc.refresh.empty': 'لم يُعثر على رموز لعدّها',
	'psc.refresh.note':
		'الأعداد مأخوذة من قاعدة البيانات الرئيسية للمستأجر وقد لا تشمل كل رموز التحديث.',
	'psc.refresh.col.total': 'الإجمالي',
	'psc.refresh.col.active': 'النشطة',
	'psc.refresh.col.revoked': 'الملغاة',
	'psc.refresh.col.expired': 'المنتهية'
};

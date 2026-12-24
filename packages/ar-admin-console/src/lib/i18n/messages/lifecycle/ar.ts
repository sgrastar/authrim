import type { jaLifecycle } from './ja';

export const arLifecycle: Record<keyof typeof jaLifecycle, string> = {
	'set.section.guests': 'حسابات الضيوف',
	'set.section.guests.desc': 'كيفية حذف الضيوف وكيف يصبحون حسابات كاملة.',
	'set.section.unfinishedSignups': 'عمليات التسجيل غير المكتملة',
	'set.section.unfinishedSignups.desc': 'ما يحدث لحسابات التسجيلات التي لم تكتمل.',
	'set.section.unfinishedSignups.advanced': 'عدد ما يُحذف في كل عملية صيانة ومدتها',
	'set.section.deletedAccounts': 'الحسابات المحذوفة',
	'set.section.deletedAccounts.desc': 'سجل الحذف، وهل يمكن إعادة التسجيل بالبريد الإلكتروني نفسه.',
	'lc.guests.title': 'قائمة حسابات الضيوف',
	'lc.guests.count': 'الحسابات: {n}',
	'lc.guests.countMore': 'عدد الحسابات المعروضة: {n}، ويوجد المزيد',
	'lc.guests.empty': 'لا توجد حسابات ضيوف',
	'lc.guests.more': 'تحميل المزيد',
	'lc.guests.moreFailed': 'تعذر تحميل الحسابات التالية. يرجى المحاولة مرة أخرى.',
	'lc.refresh': 'إعادة التحميل',
	'lc.col.account': 'معرّف الحساب',
	'lc.col.status': 'الحالة',
	'lc.col.created': 'تاريخ الإنشاء',
	'lc.col.age': 'العمر',
	'lc.col.due': 'تاريخ الحذف',
	'lc.col.dueNow': 'تاريخ الحذف الحالي',
	'lc.col.dueAfter': 'تاريخ الحذف بعد التطبيق',
	'lc.age': 'الأيام: {n}',
	'lc.due.none': 'لا يوجد',
	'lc.due.passed': 'متجاوز الموعد',
	'lc.retrying': 'إعادة محاولة الحذف',
	'lc.phase.active': 'ضيف',
	'lc.phase.upgrading': 'قيد الترقية',
	'lc.phase.registered': 'مسجّل',
	'lc.phase.deleting': 'قيد الحذف',
	'lc.phase.deleted': 'محذوف',
	'lc.retention.title': 'تطبيق إعداد الحذف على الضيوف الحاليين',
	'lc.retention.desc':
		'إعداد الحذف أدناه يشمل الضيوف الجدد فقط. عاين أثره على الضيوف الحاليين ثم طبّقه.',
	'lc.retention.unsaved': 'توجد تغييرات غير محفوظة. احفظها قبل المعاينة.',
	'lc.retention.preview': 'معاينة',
	'lc.retention.again': 'المعاينة من البداية',
	'lc.retention.nextPage': 'معاينة المئة التالية',
	'lc.retention.apply': 'تطبيق',
	'lc.retention.close': 'إغلاق',
	'lc.retention.setting': 'الإعداد المحفوظ',
	'lc.retention.off': 'الحذف التلقائي متوقف',
	'lc.retention.days': 'الحذف بعد {n} يومًا من الإنشاء',
	'lc.retention.changed': 'التواريخ التي ستتغير',
	'lc.retention.dueNow': 'المتجاوزة للموعد',
	'lc.retention.none': 'لا يوجد ضيوف ينطبق عليهم.',
	'lc.retention.cannotApply': 'يتطلب التطبيق صلاحية تغيير هذه الإعدادات.',
	'lc.retention.done':
		'تم التطبيق. المتغيرة: {applied}. دون تغيير: {unchanged}. المتخطاة لأن الحساب تغيّر: {skipped}.',
	'lc.retention.expired':
		'لم تعد هذه المعاينة صالحة (مرت 15 دقيقة أو تغيّر الإعداد). عاين مرة أخرى.',
	'lc.retention.previewFailed': 'تعذر إجراء المعاينة. يرجى المحاولة مرة أخرى.',
	'lc.retention.applyFailed': 'ربما توقف التطبيق في منتصفه. يمكنك تطبيق المعاينة نفسها مرة أخرى.',
	'lc.confirm.deleteTitle': 'تعيين تواريخ الحذف؟',
	'lc.confirm.deleteNowBody':
		'الضيوف الذين سيتغير تاريخ حذفهم: {n}. المتجاوزون للموعد الذين سيُحذفون في عملية الصيانة التالية: {due}. لا يمكن استعادة الحساب المحذوف.',
	'lc.confirm.deleteBody':
		'الضيوف الذين سيتغير تاريخ حذفهم: {n}. عند حلول الموعد تحذف الصيانة الحساب ولا يمكن استعادته.',
	'lc.confirm.keepTitle': 'إزالة تواريخ الحذف؟',
	'lc.confirm.keepBody': 'الضيوف الذين سيُزال تاريخ حذفهم: {n}. لن يُحذف أي حساب.',
	'set.k.account-lifecycle.guest.deletion_enabled': 'حذف حسابات الضيوف تلقائيًا',
	'set.k.account-lifecycle.guest.deletion_enabled.desc':
		'يشمل الضيوف الذين يُنشؤون بعد التشغيل. لا تُحذف الحسابات الموجودة.',
	'set.k.account-lifecycle.guest.deletion_after_days': 'عدد الأيام قبل حذف الضيف',
	'set.k.account-lifecycle.guest.deletion_after_days.desc':
		'تُحسب من يوم إنشاء الحساب لا من آخر استخدام.',
	'set.k.account-lifecycle.guest.upgrade_enabled': 'السماح للضيوف بالتحول إلى حساب كامل',
	'set.k.account-lifecycle.guest.upgrade_enabled.desc':
		'يتيح للضيف إضافة طريقة لتسجيل الدخول مع الاحتفاظ بالحساب نفسه.',
	'set.k.account-lifecycle.guest.upgrade_hold_minutes':
		'مدة تأجيل حذف الضيف أثناء تحوله (بالدقائق)',
	'set.k.account-lifecycle.registration.cleanup_enabled': 'حذف التسجيلات غير المكتملة',
	'set.k.account-lifecycle.registration.cleanup_enabled.desc':
		'يحذف حسابات التسجيلات المتروكة بعد انتهاء مهلتها (كل 6 ساعات).',
	'set.k.account-lifecycle.registration.pending_ttl_hours':
		'عدد الساعات قبل حذف التسجيل غير المكتمل',
	'set.k.account-lifecycle.registration.pending_ttl_hours.desc':
		'بعد الحذف يمكن التسجيل مجددًا بالبريد الإلكتروني نفسه.',
	'set.k.account-lifecycle.registration.cleanup_max_per_run':
		'الحد الأقصى للتسجيلات غير المكتملة المحذوفة في كل مرة',
	'set.k.account-lifecycle.registration.cleanup_time_budget_seconds':
		'الوقت المخصص لحذف التسجيلات غير المكتملة في كل مرة (بالثواني)',
	'set.k.account-lifecycle.deletion.tombstone_retention_days':
		'عدد أيام الاحتفاظ بسجل الحساب المحذوف',
	'set.k.account-lifecycle.deletion.tombstone_retention_days.desc':
		'يبين السجل متى حُذف الحساب ومن حذفه ولماذا. يسري على الحسابات المحذوفة بعد التغيير.',
	'set.k.account-lifecycle.deletion.block_reregistration':
		'رفض الحسابات الجديدة لعناوين البريد المحذوفة',
	'set.k.account-lifecycle.deletion.block_reregistration.desc':
		'ما دام سجل الحذف محفوظًا، لا يمكن للشخص ولا للمسؤول إنشاء حساب بالعنوان نفسه. ولا يذكر الرفض أن الحساب حُذف.'
};

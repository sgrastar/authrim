import type { jaAdminAttributes } from './ja';

export const arAdminAttributes: Record<keyof typeof jaAdminAttributes, string> = {
	'aat.notEnforced':
		'تُحفظ هذه السمات هنا، لكن واجهة Admin API لا تستخدمها بعد للسماح بالطلبات أو رفضها. تحدد الأدوار والأذونات ما يمكن للمسؤول فعله.',
	'aat.create': 'سمة جديدة',
	'aat.system': 'النظام',
	'aat.yes': 'نعم',
	'aat.no': 'لا',

	'aat.list.title': 'تعريفات السمات',
	'aat.list.noAccess': 'ليس لديك صلاحية الوصول إلى سمات المسؤولين',
	'aat.list.loadFailed': 'تعذّر تحميل السمات',
	'aat.list.empty': 'لا توجد سمات بعد',
	'aat.list.emptyBody': 'عرِّف السمات التي يمكن أن يحملها المسؤولون، مثل القسم أو مستوى التصريح.',
	'aat.list.open': 'فتح {name}',
	'aat.list.delete': 'حذف {name}',

	'aat.col.name': 'الاسم',
	'aat.col.displayName': 'اسم العرض',
	'aat.col.type': 'النوع',
	'aat.col.required': 'إلزامية',
	'aat.col.multi': 'قيم متعددة',
	'aat.col.actions': 'الإجراءات',

	'aat.type.string': 'نص',
	'aat.type.enum': 'اختيار',
	'aat.type.number': 'رقم',
	'aat.type.boolean': 'صواب / خطأ',
	'aat.type.date': 'تاريخ',
	'aat.type.array': 'قائمة',

	'aat.f.name': 'الاسم',
	'aat.f.nameHint': 'الاسم الذي تشير إليه السياسات، مثل department. لا يمكن تغييره لاحقًا.',
	'aat.f.fixed': 'لا يمكن تغييره بعد الإنشاء.',
	'aat.f.type': 'النوع',
	'aat.f.displayName': 'اسم العرض',
	'aat.f.description': 'الوصف',
	'aat.f.allowedValues': 'القيم المسموح بها',
	'aat.f.min': 'الحد الأدنى',
	'aat.f.max': 'الحد الأقصى',
	'aat.f.pattern': 'تعبير نمطي',
	'aat.f.patternHint': 'الصيغة التي ينبغي أن تطابقها القيمة. اتركه فارغًا لعدم التحديد.',
	'aat.f.required': 'إلزامية',
	'aat.f.requiredBody': 'تُسجَّل كسمة ينبغي أن يحملها كل مسؤول.',
	'aat.f.multi': 'قيم متعددة',
	'aat.f.multiBody': 'تُسجَّل كسمة يمكن أن يحمل المسؤول الواحد منها عدة قيم.',

	'aat.form.note': 'تُسجَّل شروط القيم في التعريف. ولا يجري التحقق منها بعد عند تعيين قيمة لمسؤول.',
	'aat.form.nameRequired': 'أدخل اسمًا',
	'aat.form.valuesRequired': 'أدخل قيمة واحدة مسموحًا بها على الأقل',
	'aat.form.rangeOrder': 'يجب ألا يقل الحد الأقصى عن الحد الأدنى',
	'aat.form.patternInvalid': 'هذا ليس تعبيرًا نمطيًا صالحًا',

	'aat.new.title': 'سمة جديدة',
	'aat.new.submit': 'إنشاء',
	'aat.edit.title': 'تعديل السمة',
	'aat.view.system': 'سمة خاصة بالنظام. لا يمكن تغييرها أو حذفها.',

	'aat.delete.title': 'هل تريد حذف هذه السمة؟',
	'aat.delete.body':
		'سيؤدي حذف «{name}» أيضًا إلى حذف جميع قيمها المعيَّنة للمسؤولين. لا يمكن التراجع عن ذلك.',
	'aat.delete.confirm': 'حذف',

	'aat.toast.created': 'أُنشئت السمة «{name}»',
	'aat.toast.saved': 'حُفظت السمة «{name}»',
	'aat.toast.deleted': 'حُذفت السمة «{name}»',

	'aat.error.nameTaken': 'هذا الاسم مستخدم بالفعل',
	'aat.error.forbidden': 'ليس لديك إذن لتنفيذ هذا الإجراء',
	'aat.error.notFound': 'لم يُعثر على السمة. ربما حُذفت من قبل',
	'aat.error.generic': 'تعذّر تنفيذ العملية. حاول مرة أخرى'
};

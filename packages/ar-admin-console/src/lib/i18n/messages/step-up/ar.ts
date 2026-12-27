/** The dialog that asks before a step-up. Spread into `../ar.ts`. */
export const arStepUp = {
	'stepUp.register': 'فتح التسجيل',
	'stepUp.second_factor_missing.title': 'سجّل عامل تحقق ثانيًا أولًا',
	'stepUp.second_factor_missing.body':
		'لا يوجد عامل ثانٍ مسجّل ومسموح به لهذه العملية. سجّل مفتاح أمان أو Keyring أو تطبيق مصادقة مسموحًا به في إعدادات أمان ملفك الشخصي. يُفتح التسجيل في علامة تبويب جديدة. بعد التسجيل، عُد إلى هنا وحاول تنفيذ العملية مجددًا.',
	'stepUp.second_factor_unavailable.title': 'تعذّر التحقق من تسجيل العامل الثاني',
	'stepUp.second_factor_unavailable.body':
		'لم يبدأ التحقق الإضافي لتعذّر التحقق من التسجيل. يُرجى إعادة محاولة العملية لاحقًا.',
	'stepUp.title': 'تحقق إضافي',
	'stepUp.factor.passkey': 'تحققًا واحدًا بمفتاح المرور',
	'stepUp.factor.second_factor':
		'تحققًا واحدًا بالعامل الثاني (مفتاح الأمان أو Keyring أو تطبيق المصادقة)',
	'stepUp.factorJoin': ' و',
	'stepUp.confirm': 'تحقق',
	'stepUp.level.L1': 'التحقق من الهوية',
	'stepUp.level.L2': 'تحققًا قويًا من الهوية',
	'stepUp.level.L3': 'موافقة شخصين',
	'stepUp.body': 'تتطلب هذه العملية {level}. المطلوب: {factors}. هل تريد المتابعة؟',
	'stepUp.body.approvalNext':
		'تتطلب هذه العملية {level}. المطلوب: {factors}. بعد ذلك سيُطلب من مسؤول آخر الموافقة. هل تريد المتابعة؟',
	'stepUp.body.approved':
		'وافق مسؤول آخر على هذه العملية. لتنفيذها المطلوب: {factors}. هل تريد المتابعة؟',
	'stepUp.approval.ask.title': 'طلب الموافقة',
	'stepUp.approval.ask.body':
		'تتطلب هذه العملية موافقة شخصين. لا يمكن تنفيذها إلا بعد أن يوافق عليها مسؤول آخر.',
	'stepUp.approval.ask.submit': 'إرسال الطلب',
	'stepUp.approval.note': 'ملاحظة للموافِق (اختياري)',
	'stepUp.approval.note.hint': 'سبب قيامك بذلك، ليقرأه الموافِق.',
	'stepUp.approval.operation': 'العملية',
	'stepUp.approval.expires': 'تنتهي صلاحية الطلب',
	'stepUp.approval.decidedBy': 'صاحب القرار',
	'stepUp.approval.waiting.title': 'في انتظار الموافقة',
	'stepUp.approval.waiting.body':
		'يمكنك الإغلاق والعودة لاحقًا. نفّذ العملية نفسها مرة أخرى لمعرفة حالة الطلب.',
	'stepUp.approval.waiting.body.keepOpen':
		'أبقِ هذه النافذة مفتوحة حتى تتم الموافقة على الطلب. إذا أغلقتها فسيتعين عليك إرسال الطلب من جديد.',
	'stepUp.approval.waiting.leave': 'إغلاق والعودة لاحقًا',
	'stepUp.approval.withdraw': 'إلغاء الطلب',
	'stepUp.approval.withdrawFailed': 'تعذّر إلغاء الطلب.',
	'stepUp.approval.unread': 'تعذّر التحقق من الحالة الحالية. ستتم المحاولة مرة أخرى.',
	'stepUp.approval.continue': 'متابعة',
	'stepUp.approval.denied.title': 'رُفض الطلب',
	'stepUp.approval.denied.body': 'لم تُنفَّذ العملية.',
	'stepUp.approval.expired.title': 'انتهت صلاحية الطلب',
	'stepUp.approval.expired.body':
		'لم يوافق أحد في الوقت المحدد. نفّذ العملية مرة أخرى لإرسال طلب جديد.',
	'stepUp.approval.cancelled.title': 'أُلغي الطلب',
	'stepUp.approval.cancelled.body': 'لم تُنفَّذ العملية.',
	'stepUp.approval.used.title': 'استُخدمت هذه الموافقة من قبل',
	'stepUp.approval.used.body':
		'تصلح الموافقة لمرة واحدة فقط. لتنفيذ العملية مجددًا أرسل طلبًا جديدًا.',
	'stepUp.approval.stale.title': 'لم يعد بالإمكان استخدام الموافقة',
	'stepUp.approval.stale.body':
		'لم يعد الموافِق مخولًا بالموافقة، لذلك أُلغي الطلب. نفّذ العملية مرة أخرى لإرسال طلب جديد.',
	'stepUp.approval.limit.title': 'طلبات مفتوحة أكثر من اللازم',
	'stepUp.approval.limit.body': 'بلغت الحد الأقصى للطلبات المنتظرة. ألغِ أحدها أو انتظر البتّ فيه.',
	'stepUp.approval.not_needed.title': 'لا حاجة إلى موافقة الآن',
	'stepUp.approval.not_needed.body':
		'موافقة الشخصين لا تنطبق حاليًا. تستمر العملية بتحققك أنت فقط.',
	'stepUp.op.client.trust.activate': 'تفعيل الثقة لتطبيق',
	'stepUp.op.tenant.backup.export': 'إنشاء نسخة احتياطية للمستأجر',
	'stepUp.op.admin.account.suspend': 'إيقاف حساب مسؤول',
	'stepUp.op.admin.account.delete': 'حذف مسؤول',
	'stepUp.op.admin.role.grant': 'منح دور لمسؤول',
	'stepUp.op.admin.role.revoke': 'سحب دور من مسؤول',
	'stepUp.op.admin.role.update': 'تقليص دور إداري أو حذفه',
	'stepUp.op.admin.role_assignment.shorten': 'تقصير مدة دور مسؤول أو تضييق نطاقه',
	'stepUp.op.admin.email.update': 'تغيير البريد الإلكتروني لمسؤول',
	'stepUp.op.admin_step_up.approval.decide': 'الموافقة على عملية مسؤول آخر'
};

import type { jaTenantDiscovery } from './ja';

export const arTenantDiscovery: Record<keyof typeof jaTenantDiscovery, string> = {
	'td.page.desc':
		'كيف يُنسب الطلب إلى مستأجر، وكيف يجد الزائر مستأجره عند المدخل المشترك إن لم يتسنَّ ذلك.',

	'td.order.title': 'ترتيب التحديد',
	'td.order.desc': 'يُفحص اسم المضيف وفق هذه القواعد من الأعلى؛ وأول قاعدة تنطبق هي التي تقرر.',
	'td.order.step.ui_host.title': 'مضيفات تسجيل الدخول المشتركة',
	'td.order.step.ui_host.body':
		'عناوين تسجيل الدخول المشتركة لا تسمّي أي مستأجر: الزائر عند المدخل المشترك (يُحدَّد عند النشر).',
	'td.order.step.naked_domain.title': 'النطاق الأساسي نفسه',
	'td.order.step.naked_domain.body':
		'ما إذا كان النطاق الأساسي المجرد يسمّي المستأجر الرئيسي هو إعداد نشر (NAKED_DOMAIN_AS_ISSUER).',
	'td.order.step.subdomain.title': 'عنوان المستأجر الخاص (تحت النطاق الأساسي)',
	'td.order.step.subdomain.body':
		'التسمية مباشرة تحت النطاق الأساسي هي معرّف المستأجر (acme.{base} → acme)؛ وتُرفض تسميتان أو أكثر.',
	'td.order.step.custom_domain.title': 'النطاقات المخصصة',
	'td.order.step.custom_domain.body':
		'يُطابَق أي اسم مضيف آخر مع النطاقات المخصصة النشطة المسجلة للمستأجرين.',
	'td.order.where': 'يُضبط في',
	'td.order.where.tenants': 'قائمة المستأجرين',
	'td.order.then':
		'عند معرفة المستأجر تُفتح صفحة تسجيل دخوله؛ وعند المدخل المشترك يجد الزائر مستأجره وفق الإعدادات أدناه.',
	'td.order.now': 'الآن',
	'td.order.where.domains': 'صفحة كل مستأجر ← النطاقات المخصصة (تُفتح من قائمة المستأجرين)',
	'td.order.naked.tenant': 'المستأجر الرئيسي: {tenant}',
	'td.order.fixed': 'غير قابل للتغيير',
	'td.order.sub.default': 'النطاق الافتراضي',
	'td.order.sub.defaultPrimary': 'النطاق الافتراضي، المستأجر الافتراضي',
	'td.order.noTenants': 'لا مستأجر نشط',
	'td.order.more': 'و{n} أخرى',

	'td.env.unknown': 'غير معروف',
	'td.env.none': 'لا شيء',
	'td.env.single.title': 'لهذا النشر مستأجر واحد',
	'td.env.single.body':
		'ليس للمستأجرين عناوين خاصة، لذا كل اسم مضيف هو ذلك المستأجر الواحد ولا تُستخدم صفحة البحث عن المستأجر. اضبط نطاقًا أساسيًا لتشغيل عدة مستأجرين؛ عندها تنطبق القواعد هنا.',
	'td.env.noPreview.title': 'لا يمكن عرض البيئة',
	'td.env.noPreview.body':
		'تحتاج قراءة قائمة المستأجرين والنطاقات المخصصة إلى صلاحية مدير النظام. تتبع الإعدادات أدناه أذوناتها الخاصة.',
	'td.env.loadFailed.title': 'تعذّرت قراءة البيئة',
	'td.env.loadFailed.body':
		'تعذّرت قراءة قوائم المستأجرين أو النطاقات المخصصة، لذا يجيب تجريب اسم المضيف ممّا قُرئ فقط.',
	'td.env.retry': 'إعادة القراءة',

	'td.try.title': 'جرّب اسم مضيف',
	'td.try.desc': 'أدخل عنوانًا يفتحه الناس لترى أي قاعدة يصادف وأي مستأجر يصير. لا يتغير شيء.',
	'td.try.label': 'اسم المضيف أو عنوان URL',
	'td.try.placeholder': 'مثلًا acme.{base}',
	'td.try.placeholderNoBase': 'مثلًا login.example.com',
	'td.try.hint': 'يُتجاهل المخطط والمسار والمنفذ؛ ولا تهم حالة الأحرف.',
	'td.try.empty': 'أدخل اسم مضيف لترى كيف سيُحدَّد.',
	'td.try.trace': 'القواعد المفحوصة',
	'td.try.step.matched': 'حُسم هنا',
	'td.try.step.passed': 'لا تطابق، التالي',
	'td.try.step.skipped': 'لم يُفحص',
	'td.try.step.unknown': 'لا يُعرف من هنا',
	'td.try.resultTitle': 'النتيجة',
	'td.try.result.invalid.empty': 'أدخل اسم مضيف.',
	'td.try.result.invalid.format': 'اسم مضيف غير صالح: أحرف وأرقام وشرطات تفصلها نقاط.',
	'td.try.result.single_tenant': 'المستأجر {tenant} (لهذا النشر مستأجر واحد).',
	'td.try.result.admin_ui': 'مضيف وحدة التحكم الإدارية: عنوان محجوز، وليس مستأجرًا أبدًا.',
	'td.try.result.common_entry': 'المدخل المشترك. لا مستأجر معروف بعد؛ الزائر يجد مستأجره.',
	'td.try.result.tenant.subdomain':
		'المستأجر {tenant}: التسمية الواقعة مباشرة تحت النطاق الأساسي تطابق معرّفه.',
	'td.try.result.tenant.naked_domain':
		'المستأجر {tenant}: النطاق الأساسي نفسه هو مُصدِر المستأجر الرئيسي.',
	'td.try.result.tenant.custom_domain': 'المستأجر {tenant}: اسم المضيف أحد نطاقاته المخصصة النشطة.',
	'td.try.result.tenant.unknownName': 'المعرّف {id} (ليس في قائمة المستأجرين)',
	'td.try.result.naked_domain':
		'النطاق الأساسي نفسه. بحسب إعداد من إعدادات النشر يكون هذا المستأجر الرئيسي أو «غير موجود»؛ ولا تستطيع وحدة التحكم معرفة ذلك.',
	'td.try.result.invalid.sub_subdomain':
		'مرفوض (400): عنوان فيه جزءان أو أكثر تحت النطاق الأساسي غير صالح.',
	'td.try.result.not_found.unknown_tenant': 'غير موجود (404): لا مستأجر بالمعرّف {id}.',
	'td.try.result.not_found.domain_inactive':
		'غير موجود (404): {host} مسجَّل للمستأجر {tenant} لكنه ليس نشطًا بعد (الحالة: {status}). يُحلّ متى صار نشطًا.',
	'td.try.result.not_found.no_domain':
		'غير موجود (404): لا مستأجر له هذا اسم المضيف. سجّله نطاقًا مخصصًا لاستخدامه.',
	'td.try.result.unknown.base_domain':
		'لا يمكن التحديد: لم تتم قراءة النطاق الأساسي، فلا يمكن تطبيق أي قاعدة. استخدم «القراءة مجددًا».',
	'td.try.result.unknown.domains':
		'لا يمكن التحديد: لم تتم قراءة النطاقات المخصصة، فمن غير المعروف إن كان هذا المضيف مسجلًا.',
	'td.try.tenantState': 'حالة المستأجر: {state}',
	'td.try.tenantStateWarning':
		'المستأجر غير نشط، لذا يحصل الطلب إلى هذا العنوان على «غير موجود» (404) حتى يصبح نشطًا.',
	'td.try.visitor': 'ما يصادفه من يفتح /login على هذا العنوان',
	'td.try.visitor.tenant_login': 'صفحة تسجيل دخول المستأجر مباشرة.',
	'td.try.visitor.discover_first':
		'يُرسَل أولًا إلى صفحة البحث عن المستأجر المشتركة («ابحث عن المستأجر أولًا» مفعَّل).',
	'td.try.visitor.discover': 'صفحة البحث عن المستأجر المشتركة.',
	'td.try.visitor.discover_skipped':
		'بوجود مستأجر نشط واحد يُتخطّى البحث عن المستأجر عادةً وتُفتح صفحة تسجيل دخوله (يتحقق وقت التشغيل أولًا من إمكانية الوصول إليه).',
	'td.try.visitor.error': 'خطأ؛ لا تُفتح صفحة تسجيل دخول.',
	'td.try.visitor.no_login_ui': 'لا يشغّل هذا النشر واجهة تسجيل الدخول، لذا لا يوجد /login (404).',
	'td.try.visitor.admin_ui':
		'المضيف المحجوز لوحدة التحكم الإدارية. تخدم واجهة تسجيل الدخول /login فقط حيث يكون وكيل المسار مفعّلًا؛ لا تستطيع وحدة التحكم التحديد.',
	'td.try.visitor.unknown': 'يعتمد على إعداد من إعدادات النشر.',
	'td.try.visitor.settings_unknown': 'غير معروف: لم تتم قراءة الإعدادات المحفوظة.',
	'td.try.visitorNote':
		'الإجابة من إعدادات المنصة. قد يتصرف مستأجر فعّل «تجاوز المستأجر» بشكل مختلف على عنوانه الخاص.',
	'td.try.behaviourUnsaved':
		'لا تُطبَّق التغييرات غير المحفوظة: تستند الإجابة إلى الإعدادات المحفوظة.',

	'td.method.email_exact': 'عنوان البريد الإلكتروني',
	'td.method.email_exact.desc': 'إيجاد المستأجر من عنوان البريد الإلكتروني.',
	'td.method.tenant_code': 'رمز المستأجر',
	'td.method.tenant_code.desc': 'تسمية المستأجر بكتابة رمزه.',
	'td.method.tenant_slug': 'اسم المستأجر المختصر',
	'td.method.tenant_slug.desc':
		'تسمية المستأجر بكتابة اسمه المختصر (الاسم القصير المستخدم في العناوين).',
	'td.method.wayf': 'اختيار المستأجر من قائمة',
	'td.method.wayf.desc': 'عرض المستأجرين النشطين بأسمائهم وترك الزائر يختار.',
	'td.method.none': 'فعّل طريقة واحدة على الأقل: من دونها لا يستطيع أحد إيجاد مستأجره.',
	'td.method.emailOff':
		'البريد الإلكتروني هو الطريقة الوحيدة المفعّلة، لكن «كيفية مطابقة البريد» على «غير مستخدم»، فلا تبقى طريقة. فعّل طريقة أخرى أو غيّر مطابقة البريد.',
	'td.method.manualOnly':
		'«لا تقرر تلقائيًا أبدًا» يحتاج إلى رمز المستأجر أو الاسم المختصر أو القائمة. بالبريد وحده لا يتقدم أحد.'
};

import type { jaDomains } from './ja';

export const arDomains: Record<keyof typeof jaDomains, string> = {
	'set.page.domains': 'النطاقات المخصصة',
	'set.section.domainsOrigins': 'النطاقات والمصادر المقبولة',
	'set.section.domainsOrigins.desc': 'أسماء المضيفين التي يقبل هذا المستأجر الطلبات عليها.',
	'set.section.domainsOrigins.advanced':
		'معرّفات المُصدِر ومصادر المتصفح والتمرير إلى تطبيق الخدمة',
	'set.k.tenant.allowed_domains': 'أسماء المضيفين المقبولة',
	'set.k.tenant.allowed_domains.desc':
		'أسماء مضيفين مطابقة تمامًا، مفصولة بفواصل لاتينية (,). إذا تُرك فارغًا فلا يُقبل إلا اسم مضيف المُصدِر (iss).',
	'set.k.tenant.allowed_identifiers': 'معرّفات المُصدِر والمتحقِّق المقبولة',
	'set.k.tenant.allowed_identifiers.desc':
		'معرّفات مطابقة تمامًا، مفصولة بفواصل لاتينية (,). إذا تُرك فارغًا فلا تُقبل إلا معرّفات مُصدِر هذا المستأجر.',
	'set.k.tenant.allowed_origins': 'مصادر المتصفح المسموح بها (CORS)',
	'set.k.tenant.allowed_origins.desc':
		'المصادر التي يمكنها استدعاء واجهة Direct Auth API، مفصولة بفواصل لاتينية (,). يمكن استخدام أحرف البدل (مثل https://*.pages.dev). إذا تُرك فارغًا يُسمح بمصدر المُصدِر.',
	'set.k.service-site.fallback_enabled': 'تمرير المسارات الأخرى إلى تطبيق الخدمة',
	'set.k.service-site.fallback_enabled.desc':
		'تُمرَّر طلبات المسارات التي لا يستخدمها Authrim إلى Worker تطبيق الخدمة المرتبط بالموجِّه باسم SERVICE_SITE.',
	'dom.addresses': 'أسماء المضيفين',
	'dom.all.title': 'أسماء المضيفين والمستأجرون',
	'dom.all.desc':
		'أي اسم مضيف يصل إلى أي مستأجر. النطاق الأساسي هو مُصدِر (iss) الرموز التي يصدرها ذلك المستأجر.',
	'dom.all.emptyBody': 'جميع المستأجرين يعملون على عناوينهم الافتراضية.',
	'dom.col.tenant': 'المستأجر',
	'dom.f.tenantPlaceholder': 'اختر مستأجرًا',
	'dom.f.tenantRequired': 'اختر مستأجرًا',
	'dom.unavailable': 'لا توفر هذه البيئة قائمة بالنطاقات عبر المستأجرين'
};

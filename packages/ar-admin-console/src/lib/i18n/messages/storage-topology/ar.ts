import type { jaStorageTopology } from './ja';

/** Platform → Infrastructure → Storage topology. Spread into `../ar.ts`. */
export const arStorageTopology: Record<keyof typeof jaStorageTopology, string> = {
	'stor.page.desc': 'المكان الذي تحفظ فيه المنصة بياناتها. حاليًا أرشيف السجلات فقط.',
	'stor.logArchive.title': 'أرشيف السجلات',
	'stor.logArchive.desc':
		'مدة بقاء سجلات التدقيق والأمان في D1، وكيف تقرأ شاشات السجلات الأرشيف في R2. ينطبق على جميع المستأجرين.',
	'stor.status.title': 'الحالة الحالية',
	'stor.mode': 'وضع الأرشيف',
	'stor.mode.pipeline': 'Pipelines (عن بُعد)',
	'stor.mode.scheduled': 'تصدير مجدول',
	'stor.mode.localStaging': 'التجهيز المحلي فقط',
	'stor.mode.unconfigured': 'غير مهيأ',
	'stor.engine': 'المحرك المستخدم',
	'stor.engine.current': 'current (يفتح ملفات البيانات في Worker)',
	'stor.engine.r2_sql': 'r2_sql (R2 SQL)',
	'stor.engine.source': 'مصدر الإعداد',
	'stor.source.kv': 'مضبوط في هذه الوحدة',
	'stor.source.env': 'متغير بيئة النشر',
	'stor.source.default': 'الإعداد الافتراضي في Authrim',
	'stor.token': 'رمز قراءة R2 SQL',
	'stor.token.bound': 'تم توزيعه',
	'stor.token.missing': 'لم يتم توزيعه',
	'stor.manifests': 'ملفات البيان للبيانات / حد الدمج',
	'stor.manifests.last': 'آخر دمج لملفات البيان',
	'stor.manifests.never': 'لم يحدث بعد',
	'stor.manifests.due': 'عدد ملفات البيان للبيانات يتجاوز الحد. سيدمجها تشغيل الصيانة التالي.',
	'stor.warn.tokenMissing':
		'تم اختيار r2_sql لكن هذا النشر لا يحتوي على رمز قراءة R2 SQL، لذا تفشل كل قراءات السجلات. وزّع الرمز (setup update) أو ارجع إلى current.',
	'stor.warn.tokenMissingPick': 'لا تختر r2_sql ما دام الرمز غير موزّع: ستفشل كل قراءات السجلات.',
	'stor.warn.notHonoured':
		'الأرشيف ليس في وضع Pipelines، لذا تُستخدم current بغض النظر عن الإعداد (يعمل r2_sql في وضع Pipelines فقط).',
	'stor.loadFailed': 'تعذّر تحميل حالة الأرشيف. لا يزال بإمكانك تغيير الإعدادات أدناه.',
	'set.k.log-storage.archive_query_engine': 'محرك استعلام الأرشيف',
	'set.k.log-storage.archive_query_engine.desc':
		'كيف تقرأ شاشات السجلات الأرشيف في R2. يفتح current ملفات البيانات في Worker. يسأل r2_sql خدمة R2 SQL ويقرأ دائمًا أحدث البيانات (القائمة متسقة في النهاية). يعمل في وضع Pipelines فقط ويتطلب رمز قراءة R2 SQL في النشر.',
	'set.k.log-storage.archive_query_engine.current': 'current',
	'set.k.log-storage.archive_query_engine.r2_sql': 'r2_sql',
	'set.k.log-storage.d1_retention_days': 'الأيام في D1',
	'set.k.log-storage.d1_retention_days.desc':
		'تنتقل سجلات التدقيق والأمان الأقدم من هذه المدة من D1 إلى R2. القيمة 0 تُبقي كل الصفوف في D1.',
	'set.k.log-storage.archive_read_concurrency': 'التزامن في قراءة الأرشيف',
	'set.k.log-storage.archive_read_concurrency.desc':
		'عدد ملفات بيانات الأرشيف في R2 التي تقرؤها شاشات السجلات في وقت واحد. القيمة الأعلى أسرع؛ و1 يقرأ ملفًا واحدًا في كل مرة.'
};

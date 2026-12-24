import type { jaAllSettings } from './ja';

export const arAllSettings: Record<keyof typeof jaAllSettings, string> = {
	'allset.search': 'البحث في الإعدادات',
	'allset.search.placeholder': 'الاسم أو الوصف أو اسم مفتاح API',
	'allset.tenantOnly': 'الإعدادات المتجاوزة لهذا المستأجر فقط',
	'allset.count': 'الإعدادات: {n}',
	'allset.more': 'عرض الباقي ({n})',
	'allset.open': 'فتح {page}',
	'allset.part.page': 'تُغيَّر في صفحتها الخاصة',
	'allset.part.manual': 'لا يمكن تغييرها في وحدة التحكم هذه بعد',
	'allset.part.platform': 'محددة للمنصة كلها',
	'allset.empty.title': 'لا توجد إعدادات مطابقة',
	'allset.empty.body': 'جرّب كلمات أخرى أو أزل عوامل التصفية.',
	'allset.page.diagnostics': 'سجلات التشخيص',
	'allset.page.destinations': 'وجهة النسخ الاحتياطي',

	'set.k.authentication-methods.cache_ttl': 'مدة تخزين معلومات طرق تسجيل الدخول مؤقتًا',
	'set.k.authentication-methods.cache_ttl.desc':
		'مدة الاحتفاظ بقائمة طرق تسجيل الدخول المتاحة التي تُعطى لواجهة تسجيل الدخول.',
	'set.k.authentication-methods.invitation.email_verification':
		'التحقق من البريد الإلكتروني للمدعو',
	'set.k.authentication-methods.invitation.email_verification.desc':
		'في الدعوات الموجهة إلى بريد إلكتروني محدد: هل يجب على من يسجّل إثبات أن العنوان له.',
	'set.k.authentication-methods.invitation.email_verification.optional': 'دون تحقق',
	'set.k.authentication-methods.invitation.email_verification.required': 'مع التحقق',
	'set.k.authentication-methods.signup.flow_required':
		'قبول إنشاء الحسابات ضمن مسار تسجيل الدخول فقط',
	'set.k.authentication-methods.signup.flow_required.desc':
		'عند التشغيل، لا يُقبل إنشاء حساب بمفتاح مرور أو رمز بريد إلكتروني أو تطبيق مصادقة إلا من مسار تسجيل دخول جارٍ. وتُرفض التطبيقات التي لها نموذج تسجيل خاص. لا يتأثر إنشاء الحسابات عبر موفر هوية خارجي.',
	'set.k.authentication-methods.totp.requirement_policy': 'من يجب عليه إعداد تطبيق المصادقة (TOTP)',
	'set.k.authentication-methods.totp.requirement_policy.desc':
		'سياسة تجعل إعداد تطبيق المصادقة اختياريًا أو إلزاميًا حسب المستأجر أو المستخدم أو المجموعة.',
	'set.k.credentials.email_code_ttl': 'مدة صلاحية رمز البريد الإلكتروني',
	'set.k.credentials.email_code_ttl.desc':
		'مدة إمكان استخدام الرمز المرسل بالبريد لتسجيل الدخول أو إنشاء حساب أو إعادة المصادقة.',
	'set.k.assurance.enabled': 'تطبيق مستويات الضمان (AAL وFAL)',
	'set.k.assurance.enabled.desc':
		'يطبق مستويات الضمان في NIST SP 800-63-4 على التفويض والرموز ومستند الاكتشاف. وما دام متوقفًا فلا أثر لمعظم إعدادات الضمان.',
	'set.k.assurance.default_aal': 'قوة المصادقة المطلوبة (AAL)',
	'set.k.assurance.default_aal.desc':
		'مستوى AAL الذي يجب أن يبلغه كل تسجيل دخول. عند AAL2 فأعلى، تُطلب إعادة المصادقة ممن لم يبلغه (باستثناء الضيوف).',
	'set.k.assurance.default_aal.AAL1': 'AAL1',
	'set.k.assurance.default_aal.AAL2': 'AAL2',
	'set.k.assurance.default_aal.AAL3': 'AAL3',
	'set.k.assurance.default_fal': 'حماية الرموز المطلوبة (FAL)',
	'set.k.assurance.default_fal.desc':
		'FAL1 رمز عادي، وFAL2 رمز مرتبط بمفتاح DPoP، ويتطلب FAL3 أيضًا طلب PAR موقّعًا.',
	'set.k.assurance.default_fal.FAL1': 'FAL1',
	'set.k.assurance.default_fal.FAL2': 'FAL2',
	'set.k.assurance.default_fal.FAL3': 'FAL3',
	'set.k.assurance.default_ial': 'مستوى إثبات الهوية (IAL) للحسابات التي تنشئها المؤسسة',
	'set.k.assurance.default_ial.desc':
		'مستوى IAL المسجل للحسابات التي ينشئها مسؤول أو SCIM أو استيراد CSV. يسري على الحسابات المنشأة بعد التغيير. ولا يُمنح لمن يسجّل بنفسه ولا للضيوف.',
	'set.k.assurance.default_ial.IAL1': 'IAL1',
	'set.k.assurance.default_ial.IAL2': 'IAL2',
	'set.k.assurance.default_ial.IAL3': 'IAL3',
	'set.k.assurance.scope_aal_requirements': 'مستوى AAL المطلوب لكل نطاق',
	'set.k.assurance.upstream_acr_mappings': 'مستوى AAL لكل قيمة acr من موفر هوية خارجي',
	'set.k.assurance.outbound_acr_mappings': 'مستوى AAL لكل قيمة acr تُعاد إلى التطبيقات',
	'set.k.assurance.scope_ial_requirements': 'مستوى IAL المطلوب لكل نطاق',
	'set.k.assurance.ial_assurance_values': 'قيم الضمان المرسلة لكل مستوى IAL‏ (eduPersonAssurance)',
	'set.k.assurance.saml_authn_context_aal': 'مستوى AAL لكل AuthnContextClassRef في SAML',
	'set.k.assurance.ida_profile': 'محتوى بيانات الهوية المتحقق منها (verified_claims)',
	'set.k.assurance.include_in_id_token': 'تضمين قوة المصادقة (acr) في رموز الهوية',
	'set.k.assurance.include_in_access_token': 'تضمين قوة المصادقة (acr) ووقتها في رموز الوصول',
	'set.k.assurance.fal2_requires_dpop': 'اشتراط DPoP عند FAL2 فأعلى',
	'set.k.assurance.fal2_requires_dpop.desc':
		'عند FAL2 فأعلى، تُرفض طلبات الرموز التي لا تحمل إثبات DPoP.',
	'set.k.assurance.fal3_requires_par': 'اشتراط PAR عند FAL3',
	'set.k.assurance.fal3_requires_par.desc':
		'عند FAL3، لا تُقبل إلا طلبات PAR التي وقّعها التطبيق. وتُرفض المسارات التي لا تستخدم PAR مثل مسار الأجهزة وCIBA.',

	'set.k.authentication-methods.external_providers': 'موفرو تسجيل الدخول الخارجيون المخصصون',
	'set.k.authentication-methods.external_provider_usage': 'مواضع استخدام كل تسجيل دخول خارجي',
	'set.k.tenant.saml_attribute_release_failure_message_mode':
		'الرسالة عند تعذر إرسال سمة SAML إلزامية',
	'set.k.tenant.saml_attribute_release_failure_message_mode.desc':
		'مقدار التفصيل الافتراضي في الخطأ المعاد إلى موفر الخدمة. ولإعداد موفر الخدمة نفسه الأولوية.',
	'set.k.tenant.saml_attribute_release_failure_message_mode.generic': 'رسالة عامة فقط',
	'set.k.tenant.saml_attribute_release_failure_message_mode.detailed': 'مع التفاصيل',
	'set.k.federation.saml_artifact_ttl': 'مدة صلاحية SAML Artifact',
	'set.k.federation.saml_artifact_resolution_timeout': 'مدة انتظار حل SAML Artifact',

	'set.k.authentication-methods.human_verification.login_enabled':
		'الحماية من الروبوتات: تسجيل الدخول',
	'set.k.authentication-methods.human_verification.login_enabled.desc':
		'يتحقق قبل تسجيل الدخول من أن المستخدم إنسان.',
	'set.k.authentication-methods.human_verification.signup_enabled':
		'الحماية من الروبوتات: إنشاء حساب',
	'set.k.authentication-methods.human_verification.signup_enabled.desc':
		'يتحقق قبل إنشاء الحساب من أن المستخدم إنسان.',
	'set.k.authentication-methods.human_verification.reauth_enabled':
		'الحماية من الروبوتات: إعادة المصادقة',
	'set.k.authentication-methods.human_verification.reauth_enabled.desc':
		'يتحقق قبل إعادة المصادقة من أن المستخدم إنسان.',
	'set.k.authentication-methods.human_verification.provider': 'إضافة الحماية من الروبوتات',
	'set.k.authentication-methods.human_verification.provider.desc':
		'معرّف الإضافة التي تجري التحقق.',
	'set.k.authentication-methods.human_verification.pow_max_number':
		'واجهة تسجيل الدخول الخفيفة: صعوبة المسألة الحسابية',
	'set.k.authentication-methods.human_verification.pow_max_number.desc':
		'أكبر عدد في المسألة التي يحلها المتصفح، ويجرب نحو نصفه في المتوسط. كلما كبر العدد احتاجت الأجهزة البطيئة إلى وقت أطول.',
	'set.k.authentication-methods.human_verification.pow_challenge_ttl':
		'واجهة تسجيل الدخول الخفيفة: صلاحية المسألة الحسابية (بالثواني)',
	'set.k.authentication-methods.human_verification.pow_issue_per_ip_per_minute':
		'واجهة تسجيل الدخول الخفيفة: المسائل لكل عنوان IP في الدقيقة',
	'set.k.authentication-methods.human_verification.pow_issue_per_tenant_per_minute':
		'واجهة تسجيل الدخول الخفيفة: المسائل للمستأجر كله في الدقيقة',
	'set.k.authentication-methods.human_verification.lite_txn_per_ip_per_minute':
		'واجهة تسجيل الدخول الخفيفة: مرات بدء الدخول لكل عنوان IP في الدقيقة',
	'set.k.authentication-methods.human_verification.lite_txn_per_tenant_per_minute':
		'واجهة تسجيل الدخول الخفيفة: مرات بدء الدخول للمستأجر كله في الدقيقة',
	'set.k.authentication-methods.human_verification.lite_txn_per_browser':
		'واجهة تسجيل الدخول الخفيفة: عمليات الدخول الجارية لكل متصفح',
	'set.k.rate_limit.strict': 'حد طلبات API: العمليات الحساسة',
	'set.k.rate_limit.strict.desc':
		'عدد الطلبات المقبولة في كل فترة لإصدار الرموز وتسجيل التطبيقات ونحوها.',
	'set.k.rate_limit.strict_window_seconds': 'حد طلبات API: فترة العمليات الحساسة (بالثواني)',
	'set.k.rate_limit.moderate': 'حد طلبات API: العمليات العادية',
	'set.k.rate_limit.moderate_window_seconds': 'حد طلبات API: فترة العمليات العادية (بالثواني)',
	'set.k.rate_limit.lenient': 'حد طلبات API: المعلومات العامة',
	'set.k.rate_limit.lenient.desc':
		'عدد مرات قراءة مستند الاكتشاف والمفاتيح العامة (JWKS) ونحوها في كل فترة.',
	'set.k.rate_limit.lenient_window_seconds': 'حد طلبات API: فترة المعلومات العامة (بالثواني)',
	'set.k.rate_limit.public_read': 'حد طلبات API: بيانات بدء الشاشات',
	'set.k.rate_limit.public_read_window_seconds': 'حد طلبات API: فترة بيانات بدء الشاشات (بالثواني)',
	'set.k.rate_limit.login_start': 'حد طلبات API: بدء تسجيل الدخول',
	'set.k.rate_limit.login_start_window_seconds': 'حد طلبات API: فترة بدء تسجيل الدخول (بالثواني)',
	'set.k.rate_limit.send_challenge': 'حد طلبات API: إرسال الرموز',
	'set.k.rate_limit.send_challenge_window_seconds': 'حد طلبات API: فترة إرسال الرموز (بالثواني)',
	'set.k.rate_limit.loadtest': 'حد طلبات API: اختبارات الحمل',
	'set.k.rate_limit.loadtest_window_seconds': 'حد طلبات API: فترة اختبارات الحمل (بالثواني)',
	'set.k.rate_limit.admin_write': 'حد طلبات API: التغييرات عبر واجهة الإدارة',
	'set.k.rate_limit.admin_write.desc':
		'عدد التغييرات التي يمكن لكل مسؤول أو جهاز أو وكيل إجراؤها عبر واجهة API للإدارة في كل فترة.',
	'set.k.rate_limit.admin_write_window_seconds':
		'حد طلبات API: فترة التغييرات عبر واجهة الإدارة (بالثواني)',

	'set.k.session.backchannel_enabled': 'استخدام تسجيل الخروج عبر القناة الخلفية',
	'set.k.session.backchannel_enabled.desc':
		'يُعلم الخادم مباشرةً التطبيقات التي كان الشخص يستخدمها بأنه سجّل الخروج.',
	'set.k.session.frontchannel_enabled': 'استخدام تسجيل الخروج عبر القناة الأمامية',
	'set.k.session.frontchannel_enabled.desc':
		'عند تسجيل الخروج، يحمّل المتصفح صفحات الخروج للتطبيقات المستخدمة.',
	'set.k.session.session_management_enabled': 'استخدام إدارة الجلسات (OIDC Session Management)',
	'set.k.session.session_management_enabled.desc':
		'إذا كان «نشر إطار التحقق من الجلسة» مشغّلًا أيضًا، يذكر مستند الاكتشاف عنوان الإطار.',
	'set.k.session.check_session_iframe_enabled': 'نشر إطار التحقق من الجلسة (iframe)',
	'set.k.session.check_session_iframe_enabled.desc':
		'يذكر في مستند الاكتشاف الإطار الذي تعرف به التطبيقات تغير حالة تسجيل الدخول.',
	'set.k.session.logout_webhook_enabled': 'إرسال Webhook عند تسجيل الخروج',
	'set.k.session.logout_webhook_enabled.desc':
		'يُعلم التطبيقات التي سجّلت عنوان Webhook لتسجيل الخروج.',
	'set.k.session.backchannel_include_sub': 'تضمين معرّف المستخدم في إشعارات القناة الخلفية',
	'set.k.session.backchannel_include_sid': 'تضمين معرّف الجلسة في إشعارات القناة الخلفية',
	'set.k.session.backchannel_include_sid.desc':
		'التطبيقات التي تشترط معرّف الجلسة تتلقاه حتى عند الإيقاف.',
	'set.k.session.logout_webhook_include_sub': 'تضمين معرّف المستخدم في Webhook تسجيل الخروج',
	'set.k.session.logout_webhook_include_sid': 'تضمين معرّف الجلسة في Webhook تسجيل الخروج',

	'set.k.oauth.response_types_supported': 'أنواع الاستجابة المقبولة (response_type)',
	'set.k.oauth.auth_code_ttl': 'مدة صلاحية رمز التفويض',
	'set.k.oauth.auth_code_ttl.desc':
		'المدة المتاحة للتطبيق لاستبدال رمز التفويض برموز. المدة الأقصر أكثر أمانًا.',
	'set.k.oauth.state_expiry': 'مدة صلاحية state',
	'set.k.oauth.nonce_expiry': 'مدة صلاحية nonce',
	'set.k.oauth.max_codes_per_user': 'الحد الأقصى لرموز التفويض لكل مستخدم',
	'set.k.oauth.max_codes_per_user.desc':
		'عدد رموز التفويض التي يمكن أن تكون لمستخدم واحد في الوقت نفسه. يحمي من هجمات طلب الرموز بكثرة.',
	'set.k.oauth.par_default_ttl': 'مدة صلاحية request_uri في PAR',
	'set.k.oauth.par_fapi_ttl': 'مدة صلاحية request_uri في PAR‏ (FAPI)',
	'set.k.oauth.par_fapi_ttl.desc':
		'المدة عند استخدام FAPI (60 ثانية على الأكثر). القيمة 0 تستخدم المدة العادية.',
	'set.k.oauth.https_request_uri_enabled': 'قبول request_uri بعنوان https',
	'set.k.oauth.https_request_uri_enabled.desc':
		'يسمح لـ Authrim بجلب كائن الطلب الذي ينشره التطبيق.',
	'set.k.oauth.https_request_uri_allowed_domains': 'النطاقات المسموح بها في request_uri',
	'set.k.oauth.https_request_uri_allowed_domains.desc':
		'مفصولة بفواصل. إذا تُرك فارغًا، يُقبل أي نطاق.',
	'set.k.oauth.https_request_uri_max_size': 'الحجم الأقصى لكائن الطلب المجلوب (بالبايت)',
	'set.k.oauth.https_request_uri_timeout_ms': 'مدة انتظار جلب request_uri',
	'set.k.security.dpop_nonce_resource_overrides': 'اشتراط DPoP nonce لكل مورد',
	'set.k.security.dpop_nonce_resource_overrides.desc':
		'القيمة true أو false لكل عنوان URI لمورد. وللموارد المذكورة هنا يتقدم هذا على إعداد المستأجر.',
	'set.k.security.fapi_client_assertion_audience': 'الجهة (aud) المقبولة في تأكيدات العميل',
	'set.k.security.fapi_client_assertion_audience.desc':
		'الجهة المقصودة في تأكيدات العميل الواردة إلى PAR. لا يقبل FAPI 2.0 إلا المُصدر.',
	'set.k.security.fapi_client_assertion_audience.endpoint_or_issuer': 'نقطة النهاية أو المُصدر',
	'set.k.security.fapi_client_assertion_audience.issuer': 'المُصدر فقط',
	'set.k.security.fapi_message_signing_enabled': 'تطبيق توقيع الرسائل في FAPI 2.0',
	'set.k.security.fapi_message_signing_enabled.desc':
		'يشترط توقيع كائنات الطلب واستجابات التفويض. وتتوقف التطبيقات التي لا تدعم ذلك عن العمل.',
	'set.k.security.request_object_signing_algs': 'توقيع الرسائل: الخوارزميات المقبولة لكائنات الطلب',
	'set.k.security.request_object_signing_algs.desc': 'مفصولة بفواصل.',
	'set.k.security.authorization_signing_algs':
		'توقيع الرسائل: الخوارزميات المسموح بها لاستجابات التفويض',
	'set.k.security.authorization_signing_algs.desc':
		'مفصولة بفواصل. إذا تُرك فارغًا، يُسمح بأي خوارزمية سجّلها التطبيق.',
	'set.k.security.default_authorization_signing_alg':
		'خوارزمية التوقيع الافتراضية لاستجابات التفويض',
	'set.k.security.default_authorization_signing_alg.desc':
		'تُستخدم لاستجابات التفويض الموقّعة إلى التطبيقات التي لم تسجّل خوارزمية.',
	'set.k.security.default_authorization_signing_alg.RS256': 'RS256',
	'set.k.security.default_authorization_signing_alg.ES256': 'ES256',
	'set.k.security.default_authorization_signing_alg.PS256': 'PS256',
	'set.k.security.request_object_max_age_seconds':
		'توقيع الرسائل: أقصى عمر مقبول لكائن الطلب (بالثواني)',
	'set.k.security.request_object_max_lifetime_seconds':
		'توقيع الرسائل: أطول صلاحية لكائن الطلب (بالثواني)',
	'set.k.security.request_object_clock_skew_seconds':
		'توقيع الرسائل: فرق الساعة المسموح به (بالثواني)',
	'set.k.feature.enable_rar': 'استخدام طلبات التفويض المفصلة (RAR)',
	'set.k.feature.enable_rar.desc':
		'يتيح للتطبيقات طلب أذونات دقيقة باستخدام authorization_details‏ (RFC 9396).',
	'set.k.feature.enable_client_credentials': 'استخدام بيانات اعتماد العميل',
	'set.k.feature.enable_client_credentials.desc':
		'يتيح للتطبيقات الحصول على رموز لنفسها دون مشاركة مستخدم.',
	'set.k.tokens.exchange_allowed_subject_token_types': 'تبادل الرموز: أنواع الرموز المقبولة',
	'set.k.tokens.exchange_allowed_subject_token_types.desc':
		'access_token وjwt وid_token مفصولة بفواصل. لا تُقبل رموز التحديث أبدًا.',
	'set.k.limits.token_exchange_max_resource_params': 'تبادل الرموز: الحد الأقصى لمعاملات resource',
	'set.k.limits.token_exchange_max_audience_params': 'تبادل الرموز: الحد الأقصى لمعاملات audience',
	'set.k.feature.enable_id_jag': 'إصدار ID-JAG',
	'set.k.feature.enable_id_jag.desc':
		'يتيح لتبادل الرموز إصدار منح التفويض بتأكيد الهوية (ID-JAG).',
	'set.k.tokens.id_jag_allowed_issuers': 'ID-JAG: المُصدرون الموثوقون',
	'set.k.tokens.id_jag_max_token_lifetime': 'ID-JAG: أطول مدة صلاحية (بالثواني)',
	'set.k.tokens.id_jag_include_tenant_claim': 'ID-JAG: تضمين مطالبة المستأجر',
	'set.k.tokens.id_jag_require_confidential_client': 'ID-JAG: الإصدار للتطبيقات السرية فقط',
	'set.k.oauth.userinfo_require_openid': 'اشتراط نطاق openid في UserInfo',
	'set.k.oauth.userinfo_require_openid.desc': 'إيقاف هذا يخالف مواصفة OpenID Connect.',
	'set.k.tenant.browser_public_client_mode': 'تعامل تطبيقات المتصفح مع الرموز',
	'set.k.tenant.browser_public_client_mode.desc':
		'السلوك الافتراضي للشاشات التي يوفرها Authrim. أما تطبيقات المتصفح الخاصة فهي صارمة ما لم يُحدد غير ذلك.',
	'set.k.tenant.browser_public_client_mode.strict': 'صارم (دون الاعتماد على ملفات الارتباط)',
	'set.k.tenant.browser_public_client_mode.cookie_fallback': 'استخدام ملفات الارتباط عند الحاجة',
	'set.k.tokens.introspection_strict_validation': 'التحقق الصارم من الرموز عند الاستعلام عنها',
	'set.k.tokens.introspection_expected_audience': 'الجهة (aud) المتوقعة عند الاستعلام عن الرموز',
	'set.k.tokens.introspection_expected_audience.desc':
		'الرموز التي لا تتضمن جهتها هذه القيمة يُجاب بأنها غير نشطة. إذا تُرك فارغًا، لا يُجرى هذا التحقق.',
	'set.k.oauth.error_response_format': 'صيغة استجابات الأخطاء',
	'set.k.oauth.error_response_format.oauth': 'صيغة OAuth القياسية',
	'set.k.oauth.error_response_format.problem_details': 'Problem Details‏ (RFC 7807)',
	'set.k.oauth.error_id_mode': 'متى تحمل الأخطاء معرّفًا',
	'set.k.oauth.error_id_mode.desc': 'معرّف للعثور على الخطأ في السجلات عند الاستفسار عنه.',
	'set.k.oauth.error_id_mode.all': 'كل الأخطاء',
	'set.k.oauth.error_id_mode.5xx': 'أخطاء الخادم (5xx) فقط',
	'set.k.oauth.error_id_mode.security_only': 'أخطاء الأمان فقط',
	'set.k.oauth.error_id_mode.none': 'أبدًا',
	'set.k.oauth.error_locale': 'لغة وصف الأخطاء',
	'set.k.oauth.error_locale.en': 'الإنجليزية',
	'set.k.oauth.error_locale.ja': 'اليابانية',
	'set.k.device_flow.expires_in': 'مسار الأجهزة: مدة صلاحية الرمز',
	'set.k.device_flow.expires_in.desc':
		'مدة إمكان استخدام الرمز المعروض على جهاز مثل التلفاز. يسري على الرموز الصادرة بعد التغيير.',
	'set.k.device_flow.user_code_charset': 'مسار الأجهزة: محارف الرمز',
	'set.k.device_flow.user_code_charset.desc':
		'كلما قلّت المحارف المتاحة وجب أن يطول الرمز: 7 على الأقل للحروف والأرقام، و8 للحروف الساكنة، و11 للأرقام.',
	'set.k.device_flow.user_code_charset.BASE31': 'حروف وأرقام (دون المتشابهة)',
	'set.k.device_flow.user_code_charset.BASE20': 'حروف ساكنة فقط',
	'set.k.device_flow.user_code_charset.NUMERIC': 'أرقام فقط',
	'set.k.device_flow.user_code_length': 'مسار الأجهزة: طول الرمز (بالمحارف)',
	'set.k.device_flow.poll_interval': 'مسار الأجهزة: الفاصل بين استعلامات الجهاز',
	'set.k.device_flow.max_poll_count': 'مسار الأجهزة: الحد الأقصى لاستعلامات الجهاز',
	'set.k.device_flow.max_poll_count.desc':
		'بعد هذا العدد يبطل الرمز. وإذا احتاج جهاز يلتزم بالفاصل إلى عدد أكبر، فذلك العدد هو المعتمد.',
	'set.k.device_flow.slow_down_increment': 'مسار الأجهزة: الوقت المضاف بعد كل استعلام مبكر',
	'set.k.device_flow.slow_down_increment.desc':
		'5 ثوانٍ على الأقل (RFC 8628). تضيف الأجهزة المعتادة 5 ثوانٍ كل مرة، فأبقِ القيمة 5 ما لم يكن لديك سبب.',
	'set.k.device_flow.min_expires_in': 'مسار الأجهزة: أقصر مدة صلاحية',
	'set.k.device_flow.max_expires_in': 'مسار الأجهزة: أطول مدة صلاحية',
	'set.k.device_flow.min_interval': 'مسار الأجهزة: أقصر فاصل بين الاستعلامات',
	'set.k.device_flow.max_interval': 'مسار الأجهزة: أطول فاصل بين الاستعلامات',
	'set.k.ciba.expires_in': 'CIBA: مدة صلاحية الطلب',
	'set.k.ciba.expires_in.desc': 'مدة انتظار الموافقة على جهاز آخر عندما لا يحدد التطبيق مدة.',
	'set.k.ciba.binding_message_required': 'CIBA: اشتراط رسالة التأكيد (binding_message)',
	'set.k.ciba.binding_message_required.desc': 'يرفض الطلبات التي لا تحمل رسالة تُعرض على من يوافق.',
	'set.k.ciba.user_code_enabled': 'CIBA: قبول رمز المستخدم',
	'set.k.ciba.user_code_enabled.desc':
		'يُعرض الرمز على من يوافق، لكن Authrim لا يتحقق منه. وعند الإيقاف تُرفض الطلبات التي تحمل رمزًا.',
	'set.k.ciba.poll_interval': 'CIBA: الفاصل بين استعلامات التطبيق',
	'set.k.ciba.max_poll_count': 'CIBA: الحد الأقصى لاستعلامات التطبيق',
	'set.k.ciba.max_poll_count.desc':
		'بعد هذا العدد يبطل الطلب. وإذا احتاج تطبيق يلتزم بالفاصل إلى عدد أكبر، فذلك العدد هو المعتمد.',
	'set.k.ciba.slow_down_increment': 'CIBA: الوقت المضاف بعد كل استعلام مبكر',
	'set.k.ciba.slow_down_increment.desc':
		'5 ثوانٍ على الأقل. تضيف التطبيقات المعتادة 5 ثوانٍ كل مرة، فأبقِ القيمة 5 ما لم يكن لديك سبب.',
	'set.k.ciba.min_expires_in': 'CIBA: أقصر مدة صلاحية',
	'set.k.ciba.max_expires_in': 'CIBA: أطول مدة صلاحية',
	'set.k.ciba.min_interval': 'CIBA: أقصر فاصل بين الاستعلامات',
	'set.k.ciba.max_interval': 'CIBA: أطول فاصل بين الاستعلامات',
	'set.k.ciba.max_binding_message_length': 'CIBA: الطول الأقصى لرسالة التأكيد (بالمحارف)',
	'set.k.ciba.ping_notification_timeout_ms': 'CIBA: مدة انتظار الرد على إشعار ping',
	'set.k.ciba.ping_notification_timeout_ms.desc':
		'ينتظر من يوافق أمام الشاشة حتى يصل هذا الرد، فلا تجعلها طويلة جدًا.',
	'set.k.ciba.push_notification_timeout_ms': 'CIBA: مدة انتظار الرد على إشعار push',
	'set.k.dcr.enabled': 'قبول التسجيل الديناميكي للتطبيقات (DCR)',
	'set.k.dcr.enabled.desc': 'يتيح للتطبيقات تسجيل نفسها عبر ‎/register. وعند الإيقاف يُرفض كل طلب.',
	'set.k.dcr.require_initial_access_token': 'التسجيل الديناميكي: اشتراط رمز وصول أولي',
	'set.k.dcr.require_initial_access_token.desc': 'عند الإيقاف يمكن لأي شخص تسجيل تطبيق.',
	'set.k.dcr.scope_restriction_enabled':
		'التسجيل الديناميكي: حصر التطبيقات في النطاقات التي سجّلتها',
	'set.k.dcr.allow_duplicate_software_id': 'التسجيل الديناميكي: السماح بتكرار software_id',
	'set.k.dcr.default_audience': 'التسجيل الديناميكي: قيمة audience الافتراضية',
	'set.k.dcr.default_audience.desc':
		'تُعطى لتطبيقات بيانات اعتماد العميل وCIBA التي تُسجَّل دون وجهة. لا تتغير التطبيقات المسجلة من قبل. إذا تُرك فارغًا، لا تُعطى قيمة.',
	'set.k.dcr.default_resource': 'التسجيل الديناميكي: قيمة resource الافتراضية',
	'set.k.dcr.default_resource.desc':
		'عنوان URI يبدأ بـ https يُعطى لتطبيقات بيانات اعتماد العميل وCIBA التي تُسجَّل دون وجهة. لا تتغير التطبيقات المسجلة من قبل. إذا تُرك فارغًا، لا تُعطى قيمة.',
	'set.k.discovery.claims_supported': 'المطالبات المذكورة في مستند الاكتشاف',
	'set.k.discovery.claims_supported.desc':
		'مفصولة بفواصل. إذا تُرك فارغًا، تُذكر المطالبات التي يمكن لـ Authrim إصدارها.',
	'set.k.discovery.acr_values_supported': 'قيم acr المذكورة في مستند الاكتشاف',
	'set.k.discovery.acr_values_supported.desc': 'مفصولة بفواصل.',
	'set.k.oauth.token_endpoint_auth_methods_supported':
		'طرق مصادقة العميل المذكورة في مستند الاكتشاف',
	'set.k.feature.enable_ai_scopes': 'ذكر نطاقات الذكاء الاصطناعي في مستند الاكتشاف',
	'set.k.feature.enable_ai_scopes.desc': 'يذكر ai:read وai:write وai:execute وai:admin.',

	'set.k.feature.enable_sd_jwt': 'إصدار رموز هوية SD-JWT',
	'set.k.feature.enable_sd_jwt.desc':
		'يعطي التطبيقات التي تطلبه رمز هوية يمكن الكشف عن عناصره انتقائيًا (RFC 9901).',
	'set.k.feature.enable_policy_logging': 'تسجيل قرارات الأذونات',
	'set.k.feature.enable_policy_logging.desc':
		'يسجل صاحب الإذن الذي جرى التحقق منه، والإذن نفسه، والقاعدة التي حسمت القرار.',
	'set.k.feature.enable_policy_embedding': 'تضمين الأذونات في رموز الوصول',
	'set.k.limits.max_embedded_permissions': 'الحد الأقصى للأذونات في رمز الوصول',
	'set.k.limits.max_resource_permissions': 'الحد الأقصى لأذونات الموارد لكل مستخدم',
	'set.k.limits.check_api_batch_size': 'الحد الأقصى لعمليات التحقق في طلب Check API واحد',
	'set.k.feature.enable_ai_ephemeral_auth': 'السماح بملف المستأجر المؤقت الخاص بالذكاء الاصطناعي',
	'set.k.feature.enable_custom_claim_schemas': 'إعطاء المطالبات المخصصة للتطبيقات',
	'set.k.feature.enable_custom_claim_schemas.desc':
		'يضيف المطالبات المعرّفة في المخطط إلى رموز الهوية وUserInfo والشهادات الرقمية.',
	'set.k.feature.enable_custom_claim_schemas_introspection':
		'إعادة المطالبات المخصصة عند الاستعلام عن الرموز أيضًا',
	'set.k.feature.enable_custom_claims': 'تطبيق قواعد مطالبات الرموز',
	'set.k.feature.enable_custom_claims.desc': 'يضيف المطالبات التي تنشئها القواعد إلى رموز الوصول.',
	'set.k.limits.custom_claim_schemas_max_per_target':
		'الحد الأقصى للمطالبات المخصصة المعطاة دفعة واحدة',
	'set.k.limits.max_custom_claims': 'الحد الأقصى للمطالبات المخصصة في رمز الهوية',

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
		'ما دام سجل الحذف محفوظًا، لا يمكن للشخص ولا للمسؤول إنشاء حساب بالعنوان نفسه. ولا يذكر الرفض أن الحساب حُذف.',
	'set.k.credential-enrolment.link_ttl_seconds': 'مدة صلاحية رابط تسجيل مفتاح المرور (بالثواني)',
	'set.k.credential-enrolment.link_ttl_seconds.desc':
		'مدة إمكان استخدام الرابط الذي يصدره المسؤول. المدة الأقصر أكثر أمانًا.',
	'set.k.credential-enrolment.min_issued_at_ms':
		'رفض روابط تسجيل مفتاح المرور الصادرة قبل هذا الوقت (بالمللي ثانية)',
	'set.k.credential-enrolment.min_issued_at_ms.desc':
		'بالمللي ثانية منذ 1 يناير 1970 (UTC). لإبطال الروابط السابقة بعد الانتقال إلى مركز بيانات آخر. القيمة 0 لا ترفض أي رابط.',
	'set.k.support_ops.allow_self_approval': 'عمليات الدعم: السماح بموافقة الشخص على طلبه',
	'set.k.support_ops.allow_self_approval.desc': 'أبقه متوقفًا حيث يجب أن يشارك شخصان.',
	'set.k.support_ops.duty_separation': 'عمليات الدعم: الفصل بين المهام',
	'set.k.support_ops.duty_separation.requester_approver': 'الفصل بين الطلب والموافقة',
	'set.k.support_ops.duty_separation.requester_approver_executor':
		'الفصل بين الطلب والموافقة والتنفيذ',

	'set.k.tenant.logo_uri': 'عنوان شعار المستأجر',
	'set.k.login-ui.brand_name': 'اسم العلامة',
	'set.k.login-ui.header_name': 'الاسم في الترويسة',
	'set.k.login-ui.logo_url': 'عنوان شعار واجهة تسجيل الدخول',
	'set.k.login-ui.logo_display': 'عرض الشعار',
	'set.k.login-ui.logo_display.auto': 'صورة إن وُجدت، وإلا نص',
	'set.k.login-ui.logo_display.image': 'صورة',
	'set.k.login-ui.logo_display.text': 'نص',
	'set.k.login-ui.logo_display.hidden': 'مخفي',
	'set.k.login-ui.favicon_url': 'عنوان أيقونة الموقع',
	'set.k.login-ui.brand_panel_title': 'عنوان لوحة العلامة',
	'set.k.login-ui.brand_panel_text': 'نص لوحة العلامة',
	'set.k.login-ui.supported_locales': 'اللغات المتاحة في واجهة تسجيل الدخول',
	'set.k.login-ui.default_locale': 'اللغة الافتراضية لواجهة تسجيل الدخول',
	'set.k.login-ui.primary_locales': 'اللغات المعروضة أولًا',
	'set.k.login-ui.show_english_language_names': 'إضافة الإنجليزية إلى أسماء اللغات',
	'set.k.login-ui.custom_blocks': 'المحتوى المخصص',
	'set.k.login-ui.lite_mode': 'واجهة تسجيل الدخول الخفيفة',
	'set.k.login-ui.lite_mode.off': 'غير مستخدمة',
	'set.k.login-ui.lite_mode.always': 'مستخدمة دائمًا',
	'set.k.login-ui.lite_logo': 'واجهة تسجيل الدخول الخفيفة: الشعار',
	'set.k.feature.enable_flow_engine': 'استخدام محرك المسارات',
	'set.k.feature.enable_flow_engine.desc':
		'يرتب الخادم خطوات واجهة تسجيل الدخول. وعند الإيقاف يُستخدم مسار OIDC المعتاد.',
	'set.k.tenant.ui_base_url': 'عنوان واجهة تسجيل الدخول',
	'set.k.tenant.ui_base_url.desc':
		'لتشغيل واجهة تسجيل الدخول في مكان آخر. لا يُقبل إلا أصل المُصدر أو أصل مسموح به. ولعنوان التطبيق نفسه الأولوية.',
	'set.k.tenant.ui_login_path': 'مسار صفحة تسجيل الدخول',
	'set.k.tenant.ui_consent_path': 'مسار صفحة الموافقة',
	'set.k.tenant.ui_reauth_path': 'مسار صفحة إعادة المصادقة',
	'set.k.tenant.ui_error_path': 'مسار صفحة الخطأ',
	'set.k.tenant.ui_device_path': 'مسار صفحة رمز الجهاز',
	'set.k.tenant.ui_device_authorize_path': 'مسار صفحة الموافقة على الجهاز',
	'set.k.tenant.ui_logout_complete_path': 'مسار صفحة إتمام تسجيل الخروج',
	'set.k.tenant.ui_logged_out_path': 'مسار الصفحة بعد تسجيل الخروج',
	'set.k.tenant.ui_register_path': 'مسار صفحة إنشاء الحساب',
	'set.k.self-service.account_page_enabled': 'استخدام صفحة الحساب',
	'set.k.self-service.account_page_enabled.desc':
		'ينشر الصفحة التي يدير فيها المستخدمون ملفاتهم الشخصية وطرق تسجيل دخولهم.',
	'set.k.self-service.account_page_path': 'مسار صفحة الحساب',
	'set.k.self-service.reauth_ttl_seconds':
		'المدة المتاحة لتغيير طرق تسجيل الدخول دون إعادة المصادقة (بالثواني)',
	'set.k.self-service.reauth_ttl_seconds.desc':
		'بعد مضي هذه المدة على تسجيل الدخول، تُطلب إعادة المصادقة قبل تسجيل مفتاح مرور أو تغيير البريد الإلكتروني. المدة الأقصر أكثر أمانًا.',
	'set.k.login-entry.post_login_behavior': 'الصفحة التي تُفتح بعد تسجيل الدخول',
	'set.k.login-entry.post_login_behavior.desc':
		'الوجهة بعد تسجيل الدخول مباشرةً من واجهة تسجيل الدخول دون المرور بتطبيق. أما الدخول من تطبيق فيعود إليه كالمعتاد.',
	'set.k.login-entry.post_login_behavior.home': 'الصفحة الرئيسية',
	'set.k.login-entry.post_login_behavior.account': 'صفحة الحساب',
	'set.k.login-entry.post_login_behavior.custom_url': 'عنوان محدد',
	'set.k.login-entry.post_login_behavior.app_login': 'تطبيق OIDC',
	'set.k.login-entry.post_login_behavior.saml_login': 'موفر خدمة SAML',
	'set.k.login-entry.post_login_redirect_url': 'بعد تسجيل الدخول: العنوان',
	'set.k.login-entry.post_login_redirect_url.desc':
		'يُستخدم عندما تكون الوجهة «عنوان محدد». مسار، أو عنوان https على أصل موثوق.',
	'set.k.login-entry.app_login_client_id': 'بعد تسجيل الدخول: معرّف عميل التطبيق',
	'set.k.login-entry.app_login_redirect_uri': 'بعد تسجيل الدخول: redirect_uri للتطبيق',
	'set.k.login-entry.app_login_redirect_uri.desc': 'أحد عناوين redirect_uri المسجلة للتطبيق.',
	'set.k.login-entry.app_login_final_return_to': 'بعد تسجيل الدخول: الوجهة داخل التطبيق',
	'set.k.login-entry.app_login_final_return_to.desc':
		'مسار أو عنوان يُمرر إلى التطبيق في state. يمكن تركه فارغًا.',
	'set.k.login-entry.app_login_scope': 'بعد تسجيل الدخول: نطاقات التطبيق',
	'set.k.login-entry.saml_login_sp_entity_id': 'بعد تسجيل الدخول: معرّف كيان موفر الخدمة',
	'set.k.login-entry.saml_login_relay_state': 'بعد تسجيل الدخول: قيمة RelayState لموفر الخدمة',
	'set.k.login-entry.saml_login_relay_state.desc':
		'مثل الصفحة المراد فتحها، في 80 بايت على الأكثر. يمكن تركه فارغًا.',
	'set.k.security.trusted_redirect_origins': 'الأصول الموثوقة كوجهة بعد تسجيل الدخول',
	'set.k.security.trusted_redirect_origins.desc': 'أصول https مفصولة بفواصل.',

	'set.k.diagnostic-logging.enabled': 'تسجيل سجلات التشخيص',
	'set.k.diagnostic-logging.enabled.desc':
		'يحتفظ بسجلات مفصلة للتحقيق في المشكلات ولاختبارات المطابقة.',
	'set.k.diagnostic-logging.log_level': 'مستوى السجلات المسجلة',
	'set.k.diagnostic-logging.log_level.desc': 'تُسجل السجلات من هذا المستوى فأعلى.',
	'set.k.diagnostic-logging.log_level.debug': 'تصحيح الأخطاء',
	'set.k.diagnostic-logging.log_level.info': 'معلومات',
	'set.k.diagnostic-logging.log_level.warn': 'تحذير',
	'set.k.diagnostic-logging.log_level.error': 'خطأ',
	'set.k.diagnostic-logging.http_request_enabled': 'تسجيل طلبات HTTP',
	'set.k.diagnostic-logging.http_response_enabled': 'تسجيل استجابات HTTP',
	'set.k.diagnostic-logging.token_validation_enabled': 'تسجيل خطوات التحقق من رمز الهوية',
	'set.k.diagnostic-logging.auth_decision_enabled': 'تسجيل نتائج المصادقة وأسبابها',
	'set.k.diagnostic-logging.filter_pii': 'إخفاء البيانات الشخصية في سجلات التشخيص',
	'set.k.diagnostic-logging.filter_pii.desc':
		'يخفي عناوين البريد وأرقام الهاتف والأسماء وعناوين IP في السجلات المحفوظة بخيار «كل شيء». لا توقفه إلا إذا استلزم التحقيق ذلك.',
	'set.k.diagnostic-logging.storage_mode.default': 'ما تحتفظ به سجلات التشخيص',
	'set.k.diagnostic-logging.storage_mode.default.full': 'كل شيء',
	'set.k.diagnostic-logging.storage_mode.default.masked': 'مع إخفاء البيانات الشخصية',
	'set.k.diagnostic-logging.storage_mode.default.minimal': 'الحد الأدنى فقط',
	'set.k.diagnostic-logging.storage_mode.by_client': 'ما تحتفظ به سجلات التشخيص لكل تطبيق',
	'set.k.diagnostic-logging.retention_days': 'عدد أيام الاحتفاظ بسجلات التشخيص',
	'set.k.diagnostic-logging.sdk_ingest_enabled': 'قبول سجلات التشخيص من SDK التطبيقات',
	'set.k.diagnostic-logging.merged_output_enabled': 'إخراج سجلات تشخيص الخادم وSDK معًا',
	'set.k.diagnostic-logging.merged_output_enabled.desc':
		'يرتب سجلات الجلسة حسب الوقت ويبين أي جانب كتب كلًا منها.',
	'set.k.diagnostic-logging.output_format': 'صيغة سجلات التشخيص',
	'set.k.diagnostic-logging.output_format.json': 'JSON',
	'set.k.diagnostic-logging.output_format.jsonl': 'JSON Lines',
	'set.k.diagnostic-logging.output_format.text': 'نص',
	'set.k.diagnostic-logging.token_hash_prefix_length':
		'طول تجزئة الرموز في سجلات التشخيص (بالمحارف)',
	'set.k.diagnostic-logging.http_safe_headers': 'ترويسات HTTP المحفوظة في سجلات التشخيص',
	'set.k.diagnostic-logging.http_safe_headers.desc':
		'مفصولة بفواصل. لا تُحفظ Authorization ولا Cookie أبدًا.',
	'set.k.diagnostic-logging.http_body_schema_aware':
		'حفظ الحقول المعروفة فقط من المحتوى في سجلات التشخيص',
	'set.k.dr-backup.storage_destination_id': 'معرّف وجهة النسخ الاحتياطي',
	'set.k.plugin.enabled': 'السماح بتشغيل الإضافات الخارجية',
	'set.k.plugin.enabled.desc':
		'يتيح تشغيل شيفرة الإضافات التي أضفتها لهذا المستأجر. لا تتأثر الموفرات المدمجة للبريد وCAPTCHA وتطبيق المصادقة.',
	'set.k.tenant.audit_profile_id': 'معرّف ملف التدقيق',
	'set.k.tenant.audit_profile_id.desc': 'إذا تُرك فارغًا، يُستخدم الملف الافتراضي للبيئة.',
	'set.k.tenant.residency_profile_id': 'معرّف ملف موقع البيانات',
	'set.k.tenant.residency_profile_id.desc': 'إذا تُرك فارغًا، يُستخدم الملف الافتراضي للبيئة.'
};

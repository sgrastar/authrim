import type { jaUnsupportedChange } from './ja';

export const arUnsupportedChange: { [K in keyof typeof jaUnsupportedChange]: string } = {
	'unsupportedChange.humanVerification':
		'لم يُحفظ أي شيء. لا يمكن تغيير إعدادات الحماية من الروبوتات في هذه البيئة. أعِدها إلى ما كانت عليه، ثم احفظ مرة أخرى.',
	'unsupportedChange.userCustomFields':
		'لم يُحفظ أي شيء. لا يمكن حفظ السمات المخصصة للمستخدمين في هذه البيئة. وما دامت لدى المستأجر سمات مخصصة نشطة، فلا يمكن أيضًا تعديل بقية بيانات مستخدميه.',
	'unsupportedChange.userEmail':
		'لم يُحفظ أي شيء. لا يمكن تغيير البريد الإلكتروني لمستخدم موجود في هذه البيئة. أعِده إلى ما كان عليه، ثم احفظ مرة أخرى.',
	'unsupportedChange.userType':
		'لم يُحفظ أي شيء. لا يمكن اختيار نوع المستخدم أو تغييره في هذه البيئة.'
};

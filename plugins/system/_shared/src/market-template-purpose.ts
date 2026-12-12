export const purposeTemplateTypes = ['identity_template', 'secretary_template', 'group_template'] as const;
export type PurposeTemplateType = typeof purposeTemplateTypes[number];

export function isPurposeTemplate(type: string): type is PurposeTemplateType {
  return purposeTemplateTypes.some(candidate => candidate === type);
}

export const PURPOSE_LABEL = '你可以交给它做什么';
export const PURPOSE_LENGTH_HINT = '请用 8–240 字写清可以交给它什么事、它能把什么做好';

export function templatePurpose(value: string) {
  const text = value.replace(/^[\p{White_Space}\uFEFF]+|[\p{White_Space}\uFEFF]+$/gu, '');
  const count = Array.from(text).length;
  return { text, count, valid: count >= 8 && count <= 240 };
}

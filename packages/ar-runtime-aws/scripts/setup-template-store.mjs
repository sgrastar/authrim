/**
 * The template store: the private, versioned bucket every CloudFormation template of an
 * environment is deployed from (deploy/setup-template-store.yaml). CloudFormation takes a template
 * of at most 51,200 bytes inline and of at most 1 MB from an S3 URL; only the store's own template,
 * which has no bucket to come from, is sent inline.
 */
import { AwsSetupError } from './setup-aws-cli.mjs';

/** The store's key in a config's `stacks` and a plan's `templates`; its stage is `templates`. */
export const TEMPLATE_STORE_STACK = 'templateStore';
export const TEMPLATE_STORE_STAGE = 'templates';
export const TEMPLATE_STORE_TEMPLATE = 'setup-template-store.yaml';
export const TEMPLATE_BUCKET_OUTPUT = 'TemplateBucketName';
/** The object keys are `templates/<sha256>/<file>`. */
export const TEMPLATE_PREFIX = 'templates/';
/** The largest template setup deploys from the store. */
export const HOSTED_TEMPLATE_MAX_BYTES = 1_000_000;
/** The largest template CloudFormation takes inline: the store's own only. */
export const INLINE_TEMPLATE_MAX_BYTES = 51_200;

/** An environment configured before the store existed: no update path (new environments only). */
export const ENVIRONMENT_PREDATES_TEMPLATE_STORE = 'aws_setup_environment_predates_template_store';

export const templateMaxBytes = (id) =>
  id === TEMPLATE_STORE_STACK ? INLINE_TEMPLATE_MAX_BYTES : HOSTED_TEMPLATE_MAX_BYTES;

/** The plan's templates that are deployed from the store, as `[id, pin]`. */
export const storedTemplates = (plan) =>
  Object.entries(plan.templates).filter(([id]) => id !== TEMPLATE_STORE_STACK);

/** Whether the state holds an uploaded object for exactly this template. */
export function templateStored(state, id, pin) {
  const object = state.stages[TEMPLATE_STORE_STAGE]?.objects?.[id];
  return (
    object?.sha256 === pin.sha256 &&
    object.key === `${TEMPLATE_PREFIX}${pin.sha256}/${pin.file}` &&
    typeof object.versionId === 'string' &&
    object.versionId !== ''
  );
}

/** Where a stage finds its template: the exact object version the `templates` stage recorded. */
export function storedTemplateSource({ plan, state, id }) {
  const stage = state.stages[TEMPLATE_STORE_STAGE];
  const bucket = stage?.outputs?.[TEMPLATE_BUCKET_OUTPUT];
  const pin = plan.templates[id];
  if (!pin || typeof bucket !== 'string' || !templateStored(state, id, pin))
    throw new AwsSetupError('aws_setup_template_not_uploaded');
  const { key, versionId, sha256 } = stage.objects[id];
  return { bucket, region: plan.config.target.region, key, versionId, sha256 };
}

/** The HTTPS URL CloudFormation reads, with the credentials of whoever calls it. */
export function templateUrl({ bucket, region, key, versionId }) {
  const suffix = region.startsWith('cn-') ? 'amazonaws.com.cn' : 'amazonaws.com';
  return `https://${bucket}.s3.${region}.${suffix}/${key}?versionId=${encodeURIComponent(versionId)}`;
}

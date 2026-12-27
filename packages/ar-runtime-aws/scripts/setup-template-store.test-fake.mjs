// Test-only: the template store behind the in-memory AWS fakes. It keeps what put-object sent, and
// resolves a TemplateURL as CloudFormation would: this bucket, an object that exists, in exactly
// the version asked for, whatever its bytes are (CloudFormation knows nothing of the digest in the
// key). Only the store's own stack may send its template inline.
import { readFile } from 'node:fs/promises';
import { setupDigest } from './setup-execution-state.mjs';

export function createFakeTemplateStore({ name, account, region }) {
  const bucket = `${name}-${account}-${region}-tmpl`;
  const objects = new Map();
  const store = {
    bucket,
    objects,
    /** What the store's stack is named and outputs. */
    stackName: `${name}-templates`,
    outputs: { TemplateBucketName: bucket },
    /** Set: the next put-object is stored, but its response is lost. */
    loseNextPut: false,
    owns: (input) => input.Bucket === bucket,
    async s3(action, input, args) {
      const okay = (value) => ({ exitCode: 0, stdout: JSON.stringify(value) });
      if (action === 'get-bucket-versioning') return okay({ Status: 'Enabled' });
      if (input.ExpectedBucketOwner !== account) return { exitCode: 254, stderr: 'AccessDenied' };
      const found = objects.get(input.Key);
      if (action === 'head-object')
        return found
          ? okay({
              ContentLength: found.body.length,
              ChecksumSHA256: found.checksum,
              VersionId: found.versionId,
            })
          : { exitCode: 254, stderr: 'An error occurred (404)' };
      if (action !== 'put-object') throw new Error(`unexpected s3api/${action}`);
      if (found && input.IfNoneMatch === '*')
        return { exitCode: 254, stderr: 'An error occurred (PreconditionFailed)' };
      const body = await readFile(args[args.indexOf('--body') + 1]);
      const checksum = Buffer.from(setupDigest(body), 'hex').toString('base64');
      if (checksum !== input.ChecksumSHA256)
        return { exitCode: 254, stderr: 'An error occurred (BadDigest)' };
      const versionId = `template.version_${objects.size}`;
      objects.set(input.Key, { body, checksum, versionId });
      if (store.loseNextPut) {
        store.loseNextPut = false;
        return { exitCode: 255, stderr: 'Read timeout on endpoint URL' };
      }
      return okay({ VersionId: versionId, ChecksumSHA256: checksum });
    },
    /** `{ body }`, or `{ refused }` with the CLI result CloudFormation would answer. */
    resolve(input) {
      const refused = (why) => ({
        refused: { exitCode: 254, stderr: `An error occurred (ValidationError): S3 error: ${why}` },
      });
      if ((input.TemplateBody === undefined) === (input.TemplateURL === undefined))
        throw new Error('exactly one of TemplateBody and TemplateURL');
      if (input.TemplateBody !== undefined) {
        if (input.StackName !== undefined && !input.StackName.includes(store.stackName))
          throw new Error(`${input.StackName}: an inline template`);
        if (Buffer.byteLength(input.TemplateBody) > 51_200) throw new Error('inline template size');
        return { body: input.TemplateBody };
      }
      const url = new URL(input.TemplateURL);
      if (url.protocol !== 'https:' || url.host !== `${bucket}.s3.${region}.amazonaws.com`)
        return refused('Access Denied');
      const key = decodeURIComponent(url.pathname.slice(1));
      const found = objects.get(key);
      if (!found) return refused('The specified key is missing');
      if (url.searchParams.get('versionId') !== found.versionId)
        return refused('The specified version is missing');
      return { body: found.body.toString() };
    },
  };
  return store;
}

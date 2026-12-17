/**
 * The CloudFormation document of the public hosts' CloudFront distributions, as a plain object.
 * The behaviours come from edge-behaviours.mjs (derived from the route inventory); this file only
 * decides how one behaviour or origin is written, and arranges the distributions:
 *
 * - the issuer host's distribution always exists; the admin console and the login UI join it when
 *   their host is the issuer's (conditions on the host parameters);
 * - a console-only host gets its own distribution when its host differs from the issuer's;
 * - a login-only host gets its own distribution when its host differs and the login origin is given.
 *
 * One template serves every layout: the layout is the three host parameters.
 */
const ref = (name) => ({ Ref: name });
const NO_VALUE = ref('AWS::NoValue');
const ifThen = (condition, then, otherwise = NO_VALUE) => ({
  'Fn::If': [condition, then, otherwise],
});
const equals = (a, b) => ({ 'Fn::Equals': [a, b] });
const not = (value) => ({ 'Fn::Not': [value] });
const policyId = (name) => ({ 'Fn::FindInMap': ['ManagedPolicies', 'Ids', name] });

const ALL_METHODS = ['GET', 'HEAD', 'OPTIONS', 'PUT', 'POST', 'PATCH', 'DELETE'];
const READ_METHODS = ['GET', 'HEAD'];
const READINESS_PATH = '/health/ready';

const HOST_PATTERN = '^([a-z0-9](?:[a-z0-9-]*[a-z0-9])?\\.)+[a-z][a-z0-9-]*[a-z0-9]$';
const API_DOMAIN_PATTERN = '^d-[a-z0-9]+\\.execute-api\\.[a-z0-9-]+\\.amazonaws\\.com$';
const EXECUTE_API_PATTERN = '^[a-z0-9]+\\.execute-api\\.[a-z0-9-]+\\.amazonaws\\.com$';
const BUCKET_DOMAIN_PATTERN =
  '^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]\\.s3\\.[a-z0-9-]+\\.amazonaws\\.com$';
const GLOBAL_CERTIFICATE_PATTERN =
  '^$|^arn:(aws|aws-cn|aws-us-gov):acm:us-east-1:[0-9]{12}:certificate/[0-9a-fA-F-]+$';

/** Origin id of each inventory origin inside a distribution. */
const ORIGIN_ID = {
  api: 'api',
  'console-lambda': 'console',
  'console-static': 'console-static',
  'login-lambda': 'login',
  'login-static': 'login-static',
};

/** The cache behaviour fields of one origin kind (without the path pattern). */
function behaviourFields(origin, pathPattern) {
  const targetOriginId = ORIGIN_ID[origin];
  if (origin === 'console-static' || origin === 'login-static') {
    return {
      TargetOriginId: targetOriginId,
      ViewerProtocolPolicy: 'redirect-to-https',
      AllowedMethods: READ_METHODS,
      CachedMethods: READ_METHODS,
      Compress: true,
      CachePolicyId: policyId('CachingOptimized'),
      ResponseHeadersPolicyId: ref('StaticResponseHeadersPolicy'),
    };
  }
  if (origin === 'console-lambda') {
    // Never cached; the viewer Host is not forwarded to the console's execute-api endpoint.
    return {
      TargetOriginId: targetOriginId,
      ViewerProtocolPolicy: 'redirect-to-https',
      AllowedMethods: ALL_METHODS,
      Compress: true,
      CachePolicyId: policyId('CachingDisabled'),
      OriginRequestPolicyId: policyId('AllViewerExceptHostHeader'),
    };
  }
  // The API and the login Lambda are reached through a regional custom domain chosen by Host:
  // all viewer headers plus CloudFront's own (CloudFront-Viewer-Address is the client address the
  // runtime uses). Never cached.
  const readOnly = pathPattern === READINESS_PATH;
  return {
    TargetOriginId: targetOriginId,
    ViewerProtocolPolicy: origin === 'api' ? 'https-only' : 'redirect-to-https',
    AllowedMethods: readOnly ? READ_METHODS : ALL_METHODS,
    ...(readOnly ? { CachedMethods: READ_METHODS } : {}),
    Compress: origin === 'login-lambda',
    CachePolicyId: policyId('CachingDisabled'),
    OriginRequestPolicyId: policyId('AllViewerAndCloudFrontHeaders'),
  };
}

const behaviour = ({ pathPattern, origin }) => ({
  PathPattern: pathPattern,
  ...behaviourFields(origin, pathPattern),
});

const customOrigin = (id, domainName, extra = {}) => ({
  Id: id,
  DomainName: domainName,
  ...extra,
  CustomOriginConfig: {
    OriginProtocolPolicy: 'https-only',
    OriginSSLProtocols: ['TLSv1.2'],
    OriginReadTimeout: 30,
  },
});

const apiOrigin = (domainParameter) =>
  customOrigin('api', ref(domainParameter), {
    OriginCustomHeaders: [
      {
        HeaderName: 'x-authrim-origin-verify',
        // The only dynamic reference: CloudFormation resolves it into this header.
        HeaderValue: ifThen(
          'HasOriginVerifySecretReference',
          {
            'Fn::Sub':
              '{{resolve:secretsmanager:${OriginVerifySecretArn}:SecretString:awsAdminIngressVerifySecret::${OriginVerifySecretVersionId}}}',
          },
          ref('OriginVerifySecret')
        ),
      },
    ],
  });

const staticOrigin = (id, domainParameter, prefixParameter) => ({
  Id: id,
  DomainName: ref(domainParameter),
  ...(prefixParameter ? { OriginPath: ref(prefixParameter) } : {}),
  OriginAccessControlId: { 'Fn::GetAtt': ['StaticOriginAccessControl', 'Id'] },
  S3OriginConfig: { OriginAccessIdentity: '' },
});

const consoleOrigins = () => [
  customOrigin('console', ref('ConsoleOriginDomainName')),
  staticOrigin('console-static', 'ConsoleStaticBucketDomainName', 'ConsoleStaticAssetsPrefix'),
];
const loginOrigins = () => [
  customOrigin('login', ref('LoginOriginDomainName')),
  staticOrigin('login-static', 'LoginStaticBucketDomainName'),
];

function distribution({ host, certificate, origins, defaultOrigin, behaviours, condition }) {
  return {
    Type: 'AWS::CloudFront::Distribution',
    ...(condition ? { Condition: condition } : {}),
    Properties: {
      Tags: [{ Key: 'authrim:stack', Value: ref('AWS::StackName') }],
      DistributionConfig: {
        Enabled: true,
        HttpVersion: 'http2and3',
        IPV6Enabled: true,
        PriceClass: ref('PriceClass'),
        Aliases: ifThen(`Has${certificate}`, [ref(host)]),
        ViewerCertificate: ifThen(
          `Has${certificate}`,
          {
            AcmCertificateArn: ref(certificate),
            SslSupportMethod: 'sni-only',
            MinimumProtocolVersion: 'TLSv1.2_2021',
          },
          { CloudFrontDefaultCertificate: true, MinimumProtocolVersion: 'TLSv1' }
        ),
        Origins: origins,
        ...(behaviours.length > 0 ? { CacheBehaviors: behaviours } : {}),
        DefaultCacheBehavior: behaviourFields(defaultOrigin, undefined),
      },
    },
  };
}

const plainBehaviours = (list) => list.map(behaviour);

/** Parameters that name a distribution's host: one slot per role-set of the layout. */
function parameters() {
  const text = (description, extra = {}) => ({
    Type: 'String',
    Description: description,
    ...extra,
  });
  const optional = (description, pattern) =>
    text(description, { Default: '', AllowedPattern: pattern });
  return {
    IssuerHost: text('Public host of the issuer (no scheme or port).', {
      AllowedPattern: HOST_PATTERN,
    }),
    LoginHost: text('Public host of the login UI; the issuer host when they share it.', {
      AllowedPattern: HOST_PATTERN,
    }),
    AdminHost: text('Public host of the admin console; the issuer host when they share it.', {
      AllowedPattern: HOST_PATTERN,
    }),
    IssuerCertificateArn: optional(
      'us-east-1 ACM certificate covering the issuer host; empty serves only the CloudFront domain.',
      GLOBAL_CERTIFICATE_PATTERN
    ),
    LoginCertificateArn: optional(
      'us-east-1 ACM certificate covering the login host when it is separate.',
      GLOBAL_CERTIFICATE_PATTERN
    ),
    AdminCertificateArn: optional(
      'us-east-1 ACM certificate covering the admin host when it is separate.',
      GLOBAL_CERTIFICATE_PATTERN
    ),
    PriceClass: {
      Type: 'String',
      Default: 'PriceClass_200',
      AllowedValues: ['PriceClass_100', 'PriceClass_200', 'PriceClass_All'],
    },
    IssuerApiDomainName: text(
      'Regional domain name of the serving API custom domain for the issuer host (workload output).',
      { AllowedPattern: API_DOMAIN_PATTERN }
    ),
    AdminApiDomainName: optional(
      'Regional domain name of the serving API custom domain for a separate admin host; required then.',
      `^$|${API_DOMAIN_PATTERN.slice(1)}`
    ),
    LoginApiDomainName: optional(
      'Regional domain name of the serving API custom domain for a separate login host; empty until the stage that forwards API paths there.',
      `^$|${API_DOMAIN_PATTERN.slice(1)}`
    ),
    OriginVerifySecret: {
      Type: 'String',
      Default: '',
      NoEcho: true,
      AllowedPattern: '^$|^[A-Za-z0-9_-]{43,128}$',
      Description:
        'The serving function origin-verify secret, sent to every API origin as x-authrim-origin-verify. Give this or OriginVerifySecretArn.',
    },
    OriginVerifySecretArn: optional(
      'In place of OriginVerifySecret: a secret whose awsAdminIngressVerifySecret field CloudFormation reads itself, pinned by OriginVerifySecretVersionId.',
      '^$|^arn:(aws|aws-cn|aws-us-gov):secretsmanager:[a-z0-9-]+:[0-9]{12}:secret:[A-Za-z0-9/_+=.@!-]+$'
    ),
    OriginVerifySecretVersionId: optional(
      'Pinned version of OriginVerifySecretArn.',
      '^$|^[A-Za-z0-9-]{32,64}$'
    ),
    ConsoleOriginDomainName: text(
      'Execute-api domain of the console stack (its ConsoleOriginDomainName output).',
      { AllowedPattern: EXECUTE_API_PATTERN }
    ),
    ConsoleStaticBucketName: text('Name of the console static bucket (the console stack output).', {
      AllowedPattern: '^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$',
    }),
    ConsoleStaticBucketDomainName: text(
      'Regional domain of the console static bucket (the console stack output).',
      { AllowedPattern: BUCKET_DOMAIN_PATTERN }
    ),
    ConsoleStaticAssetsPrefix: optional(
      'Key prefix the console static files are uploaded under (leading slash, no trailing slash).',
      '^$|^/[A-Za-z0-9!_.()-]+(/[A-Za-z0-9!_.()-]+)*$'
    ),
    LoginOriginDomainName: optional(
      'Domain of the login UI Lambda origin; empty while no login UI is deployed (no login origin or behaviour is created).',
      `^$|${API_DOMAIN_PATTERN.slice(1)}`
    ),
    LoginStaticBucketDomainName: optional(
      'Regional domain of the login UI static bucket; set together with LoginOriginDomainName.',
      `^$|${BUCKET_DOMAIN_PATTERN.slice(1)}`
    ),
  };
}

function conditions() {
  const empty = (name) => equals(ref(name), '');
  const set = (name) => not(empty(name));
  return {
    IssuerHostIsAdmin: equals(ref('AdminHost'), ref('IssuerHost')),
    IssuerHostIsLogin: equals(ref('LoginHost'), ref('IssuerHost')),
    AdminOnlyHost: not({ Condition: 'IssuerHostIsAdmin' }),
    LoginOnlyHost: not({ Condition: 'IssuerHostIsLogin' }),
    HasLoginOrigin: set('LoginOriginDomainName'),
    HasLoginApi: set('LoginApiDomainName'),
    IssuerHostServesLogin: {
      'Fn::And': [{ Condition: 'IssuerHostIsLogin' }, { Condition: 'HasLoginOrigin' }],
    },
    HasLoginDistribution: {
      'Fn::And': [{ Condition: 'LoginOnlyHost' }, { Condition: 'HasLoginOrigin' }],
    },
    HasIssuerCertificateArn: set('IssuerCertificateArn'),
    HasLoginCertificateArn: set('LoginCertificateArn'),
    HasAdminCertificateArn: set('AdminCertificateArn'),
    HasOriginVerifySecretReference: set('OriginVerifySecretArn'),
  };
}

function rules(loginApiNeeded) {
  const both = (a, b) => ({ 'Fn::Or': [empty(a), empty(b)] });
  const empty = (name) => equals(ref(name), '');
  return {
    LoginAndAdminHostsNeedTheIssuer: {
      Assertions: [
        {
          Assert: {
            'Fn::Or': [
              not(equals(ref('LoginHost'), ref('AdminHost'))),
              equals(ref('LoginHost'), ref('IssuerHost')),
            ],
          },
          AssertDescription:
            'The login UI and the admin console may share a host only when it is the issuer host.',
        },
      ],
    },
    SeparateAdminHostNeedsApiDomain: {
      RuleCondition: not(equals(ref('AdminHost'), ref('IssuerHost'))),
      Assertions: [
        {
          Assert: not(empty('AdminApiDomainName')),
          AssertDescription: 'A separate admin host needs AdminApiDomainName.',
        },
      ],
    },
    ...(loginApiNeeded
      ? {
          SeparateLoginHostNeedsApiDomain: {
            RuleCondition: {
              'Fn::And': [
                not(equals(ref('LoginHost'), ref('IssuerHost'))),
                not(empty('LoginOriginDomainName')),
              ],
            },
            Assertions: [
              {
                Assert: not(empty('LoginApiDomainName')),
                AssertDescription: 'A separate login host needs LoginApiDomainName.',
              },
            ],
          },
        }
      : {}),
    LoginOriginsComeTogether: {
      Assertions: [
        {
          Assert: {
            'Fn::Or': [
              { 'Fn::And': [empty('LoginOriginDomainName'), empty('LoginStaticBucketDomainName')] },
              {
                'Fn::And': [
                  not(empty('LoginOriginDomainName')),
                  not(empty('LoginStaticBucketDomainName')),
                ],
              },
            ],
          },
          AssertDescription:
            'LoginOriginDomainName and LoginStaticBucketDomainName must be both empty or both set.',
        },
      ],
    },
    OriginVerifySecretOneSource: {
      Assertions: [
        {
          Assert: {
            'Fn::Or': [not(empty('OriginVerifySecret')), not(empty('OriginVerifySecretArn'))],
          },
          AssertDescription: 'Give OriginVerifySecret or OriginVerifySecretArn.',
        },
        {
          Assert: both('OriginVerifySecret', 'OriginVerifySecretArn'),
          AssertDescription: 'Give OriginVerifySecret or OriginVerifySecretArn, not both.',
        },
        {
          Assert: {
            'Fn::Or': [
              {
                'Fn::And': [empty('OriginVerifySecretArn'), empty('OriginVerifySecretVersionId')],
              },
              {
                'Fn::And': [
                  not(empty('OriginVerifySecretArn')),
                  not(empty('OriginVerifySecretVersionId')),
                ],
              },
            ],
          },
          AssertDescription:
            'OriginVerifySecretArn and OriginVerifySecretVersionId must be both empty or both set.',
        },
      ],
    },
  };
}

/**
 * The issuer distribution's behaviours when the admin console and/or the login UI may share its
 * host: the union in specificity order, each wrapped in the condition of the role that brings it.
 */
function issuerBehaviours({ issuerAdmin, issuerLogin, issuerBoth }) {
  const key = (item) => `${item.pathPattern}\n${item.origin}`;
  const admin = new Set(issuerAdmin.behaviours.map(key));
  const login = new Set(issuerLogin.behaviours.map(key));
  const union = new Set([...admin, ...login]);
  if (
    union.size !== issuerBoth.behaviours.length ||
    issuerBoth.behaviours.some((item) => !union.has(key(item)))
  )
    throw new Error('aws_edge_behaviour_groups_inconsistent');
  return issuerBoth.behaviours.map((item) => {
    const inAdmin = admin.has(key(item));
    const inLogin = login.has(key(item));
    if (inAdmin && inLogin) throw new Error('aws_edge_behaviour_groups_inconsistent');
    return ifThen(inAdmin ? 'IssuerHostIsAdmin' : 'IssuerHostServesLogin', behaviour(item));
  });
}

export function edgeTemplate({ issuer, issuerAdmin, issuerLogin, issuerBoth, admin, login }) {
  const loginApi = login.behaviours.some((item) => item.origin === 'api');
  const resources = {
    StaticOriginAccessControl: {
      Type: 'AWS::CloudFront::OriginAccessControl',
      Properties: {
        OriginAccessControlConfig: {
          Name: { 'Fn::Sub': '${AWS::StackName}-static' },
          OriginAccessControlOriginType: 's3',
          SigningBehavior: 'always',
          SigningProtocol: 'sigv4',
        },
      },
    },
    StaticResponseHeadersPolicy: {
      Type: 'AWS::CloudFront::ResponseHeadersPolicy',
      Metadata: {
        'com.aws.cloudformation.Context': {
          why: 'Adds nosniff to the static files.',
          must: [
            'Never set Cache-Control here. A response headers policy also applies to error responses, so a missing file would be cached for a year. The one-year Cache-Control is object metadata set at upload and therefore only on successful responses.',
          ],
        },
      },
      Properties: {
        ResponseHeadersPolicyConfig: {
          Name: { 'Fn::Sub': '${AWS::StackName}-static-headers' },
          SecurityHeadersConfig: { ContentTypeOptions: { Override: true } },
        },
      },
    },
    ConsoleStaticBucketPolicy: {
      Type: 'AWS::S3::BucketPolicy',
      Metadata: {
        'com.aws.cloudformation.Context': {
          why: 'Allows only the distribution that serves the console to read the console static files, and requires TLS.',
          must: ["The CloudFront condition uses that distribution's ARN, not a wildcard."],
        },
      },
      Properties: {
        Bucket: ref('ConsoleStaticBucketName'),
        PolicyDocument: {
          Version: '2012-10-17',
          Statement: [
            {
              Sid: 'AllowConsoleDistributionRead',
              Effect: 'Allow',
              Principal: { Service: 'cloudfront.amazonaws.com' },
              Action: 's3:GetObject',
              Resource: { 'Fn::Sub': 'arn:${AWS::Partition}:s3:::${ConsoleStaticBucketName}/*' },
              Condition: {
                StringEquals: {
                  'AWS:SourceArn': ifThen(
                    'IssuerHostIsAdmin',
                    {
                      'Fn::Sub':
                        'arn:${AWS::Partition}:cloudfront::${AWS::AccountId}:distribution/${IssuerDistribution}',
                    },
                    {
                      'Fn::Sub':
                        'arn:${AWS::Partition}:cloudfront::${AWS::AccountId}:distribution/${AdminDistribution}',
                    }
                  ),
                },
              },
            },
            {
              Sid: 'DenyInsecureTransport',
              Effect: 'Deny',
              Principal: '*',
              Action: 's3:*',
              Resource: [
                { 'Fn::Sub': 'arn:${AWS::Partition}:s3:::${ConsoleStaticBucketName}' },
                { 'Fn::Sub': 'arn:${AWS::Partition}:s3:::${ConsoleStaticBucketName}/*' },
              ],
              Condition: { Bool: { 'aws:SecureTransport': 'false' } },
            },
          ],
        },
      },
    },
    IssuerDistribution: distribution({
      host: 'IssuerHost',
      certificate: 'IssuerCertificateArn',
      defaultOrigin: issuer.defaultOrigin,
      origins: [
        apiOrigin('IssuerApiDomainName'),
        ...consoleOrigins().map((origin) => ifThen('IssuerHostIsAdmin', origin)),
        ...loginOrigins().map((origin) => ifThen('IssuerHostServesLogin', origin)),
      ],
      behaviours: issuerBehaviours({ issuerAdmin, issuerLogin, issuerBoth }),
    }),
    AdminDistribution: distribution({
      host: 'AdminHost',
      certificate: 'AdminCertificateArn',
      condition: 'AdminOnlyHost',
      defaultOrigin: admin.defaultOrigin,
      origins: [...consoleOrigins(), apiOrigin('AdminApiDomainName')],
      behaviours: plainBehaviours(admin.behaviours),
    }),
    LoginDistribution: distribution({
      host: 'LoginHost',
      certificate: 'LoginCertificateArn',
      condition: 'HasLoginDistribution',
      defaultOrigin: login.defaultOrigin,
      origins: [...loginOrigins(), ifThen('HasLoginApi', apiOrigin('LoginApiDomainName'))],
      behaviours: plainBehaviours(login.behaviours),
    }),
  };
  // The issuer host may not reference an API origin that a console-only slot owns: each
  // distribution carries only its own origins (checked by the template test).
  return {
    AWSTemplateFormatVersion: '2010-09-09',
    Description:
      'Authrim public hosts: one CloudFront distribution per public host (issuer, plus a separate admin console host and a separate login UI host when the layout has them). The behaviours are generated from the route inventory.',
    Metadata: {
      'com.aws.cloudformation.Context': {
        must: [
          'The origin-verify secret is a NoEcho parameter or a version-pinned dynamic reference; it is never an output.',
          'Every distribution keeps the TLS policy, HTTP versions and managed policies of the console distribution it replaces.',
          'Generated by scripts/edge-behaviours.mjs; do not edit by hand.',
        ],
      },
    },
    Parameters: parameters(),
    Rules: rules(loginApi),
    Conditions: conditions(),
    Mappings: {
      // AWS managed CloudFront policy IDs.
      ManagedPolicies: {
        Ids: {
          CachingOptimized: '658327ea-f89d-4fab-a63d-7e88639e58f6',
          CachingDisabled: '4135ea2d-6df8-44a3-9df3-4b5a84be39ad',
          AllViewerExceptHostHeader: 'b689b0a8-53d0-40ab-baf2-68738e2966ac',
          AllViewerAndCloudFrontHeaders: '33f36d7e-f396-46d9-90e0-52428a34d9dc',
        },
      },
    },
    Resources: resources,
    Outputs: {
      IssuerDistributionId: { Value: ref('IssuerDistribution') },
      IssuerDistributionDomainName: {
        Value: { 'Fn::GetAtt': ['IssuerDistribution', 'DomainName'] },
      },
      AdminDistributionId: { Condition: 'AdminOnlyHost', Value: ref('AdminDistribution') },
      AdminDistributionDomainName: {
        Condition: 'AdminOnlyHost',
        Value: { 'Fn::GetAtt': ['AdminDistribution', 'DomainName'] },
      },
      LoginDistributionId: { Condition: 'HasLoginDistribution', Value: ref('LoginDistribution') },
      LoginDistributionDomainName: {
        Condition: 'HasLoginDistribution',
        Value: { 'Fn::GetAtt': ['LoginDistribution', 'DomainName'] },
      },
    },
  };
}

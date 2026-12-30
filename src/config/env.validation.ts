import { applyDecorators } from '@nestjs/common';
import { plainToInstance, Transform, Type } from 'class-transformer';
import {
  IsEnum,
  isEmail,
  IsInt,
  IsNotEmpty,
  IsNotIn,
  IsOptional,
  IsString,
  IsUrl,
  Matches,
  Max,
  Min,
  MinLength,
  Validate,
  ValidationError,
  ValidatorConstraint,
  ValidatorConstraintInterface,
  validateSync,
} from 'class-validator';

import { DURATION, durationMilliseconds } from './duration';
import { isPublishedPlaceholder } from './published-placeholders';

export const placeholderMessage = (variable: string): string =>
  `${variable} still holds the placeholder from .env.example, which is published in this repository and is not a secret`;

export enum NodeEnvironment {
  Development = 'development',
  Test = 'test',
  Production = 'production',
}

export enum LogLevel {
  Fatal = 'fatal',
  Error = 'error',
  Warn = 'warn',
  Info = 'info',
  Debug = 'debug',
  Trace = 'trace',
  Silent = 'silent',
}

const STRIPE_API_VERSION = /^\d{4}-\d{2}-\d{2}(\.[a-z]+)?$/;

// Stripe's zero- and three-decimal currencies, from https://docs.stripe.com/currencies.
const CURRENCIES_WITHOUT_TWO_DECIMALS = [
  'BIF',
  'CLP',
  'DJF',
  'GNF',
  'JPY',
  'KMF',
  'KRW',
  'MGA',
  'PYG',
  'RWF',
  'UGX',
  'VND',
  'VUV',
  'XAF',
  'XOF',
  'XPF',
  'BHD',
  'JOD',
  'KWD',
  'OMR',
  'TND',
];

const toBoolean = ({ value }: { value: unknown }): unknown => {
  if (typeof value !== 'string') return value;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0') return false;
  return value;
};

const toTrustProxy = ({ value }: { value: unknown }): unknown => {
  if (typeof value !== 'string') return value;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'false') return false;
  if (/^\d+$/.test(normalized)) return Number(normalized);
  return value;
};

// The cors package compares each entry with the browser's Origin header as an
// exact string, and a browser sends scheme, host and port only, lower-cased
// and without a default port or a trailing slash. Any other spelling never
// matches, so every cross-origin call from that site was refused.
const isOrigin = (entry: string): boolean => {
  try {
    return new URL(entry).origin === entry;
  } catch {
    return false;
  }
};

@ValidatorConstraint({ name: 'origins' })
class OriginsConstraint implements ValidatorConstraintInterface {
  validate(value: unknown): boolean {
    if (typeof value !== 'string') return false;
    const entries = value
      .split(',')
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
    return entries.length > 0 && entries.every(isOrigin);
  }
}

const AreOrigins = () =>
  Validate(OriginsConstraint, {
    message:
      'CORS_ALLOWED_ORIGINS must list origins such as https://shop.example.com, separated by commas, with no path, trailing slash or default port',
  });

// Every email is sent from this address, and a send that fails is only
// logged, so a value with no address must stop the boot instead.
const MAIL_FROM_WITH_NAME = /^[^<>]*<([^<>]+)>$/;

@ValidatorConstraint({ name: 'mailFrom' })
class MailFromConstraint implements ValidatorConstraintInterface {
  validate(value: unknown): boolean {
    if (typeof value !== 'string') return false;
    const trimmed = value.trim();
    const address = MAIL_FROM_WITH_NAME.exec(trimmed)?.[1] ?? trimmed;
    return isEmail(address);
  }
}

const IsMailFrom = () =>
  Validate(MailFromConstraint, {
    message:
      'MAIL_FROM must be one sender address, bare or as Name <address@example.com>',
  });

const IsTrustProxy = () =>
  Validate(TrustProxyConstraint, {
    message:
      'TRUST_PROXY must be false, or the number of reverse proxies in front of the app (true is rejected: it makes the client IP spoofable)',
  });

@ValidatorConstraint({ name: 'trustProxy' })
class TrustProxyConstraint implements ValidatorConstraintInterface {
  validate(value: unknown): boolean {
    if (value === false) return true;
    return Number.isInteger(value) && (value as number) >= 0;
  }
}

// A JWT's exp is a whole second, so a TTL under one second signs a token that
// is already expired, and a reset token created with it is too.
const MINIMUM_DURATION_MS = 1_000;

// Past about 270,000 years a token's expiry is no valid Date: jsonwebtoken
// still signs it, but accessTokenExpiresAt cannot be written and every
// sign-in answers 500. A century is far inside that and past any real TTL.
const MAXIMUM_DURATION_MS = 100 * 31_536_000_000;

@ValidatorConstraint({ name: 'durationRange' })
class DurationRangeConstraint implements ValidatorConstraintInterface {
  validate(value: unknown): boolean {
    if (typeof value !== 'string' || !DURATION.test(value)) return false;
    try {
      const milliseconds = durationMilliseconds(value);
      return (
        milliseconds >= MINIMUM_DURATION_MS &&
        milliseconds <= MAXIMUM_DURATION_MS
      );
    } catch {
      return false;
    }
  }
}

const IsUsableDuration = () =>
  Validate(DurationRangeConstraint, {
    message: ({ property }) => `${property} must be between 1s and 100y`,
  });

const MAX_TIMER_SECONDS = Math.floor((2 ** 31 - 1) / 1000);

const IsRateLimit = (): PropertyDecorator =>
  applyDecorators(
    Type(() => Number),
    IsInt({ message: '$property must be an integer' }),
    Min(1),
  );

// The throttler expires each window with setTimeout, which runs a delay above
// 2^31 - 1 ms after 1 ms instead, so a longer window let every request through.
const IsRateWindow = (): PropertyDecorator =>
  applyDecorators(
    IsRateLimit(),
    Max(MAX_TIMER_SECONDS, {
      message: `$property must not be greater than ${MAX_TIMER_SECONDS} (about 24 days)`,
    }),
  );

export class EnvironmentVariables {
  @IsEnum(NodeEnvironment)
  NODE_ENV!: NodeEnvironment;

  @Type(() => Number)
  @IsInt({ message: 'PORT must be an integer' })
  @Min(1)
  @Max(65535)
  PORT!: number;

  @IsEnum(LogLevel)
  LOG_LEVEL!: LogLevel;

  @Matches(/^postgres(ql)?:\/\/.+/, {
    message: 'DATABASE_URL must be a postgresql:// connection string',
  })
  DATABASE_URL!: string;

  @Matches(/^rediss?:\/\/.+/, {
    message: 'REDIS_URL must be a redis:// or rediss:// connection string',
  })
  REDIS_URL!: string;

  @IsString()
  @IsNotEmpty()
  @AreOrigins()
  CORS_ALLOWED_ORIGINS!: string;

  @Transform(toTrustProxy)
  @IsTrustProxy()
  TRUST_PROXY!: false | number;

  @MinLength(32, {
    message: 'JWT_ACCESS_SECRET must be at least 32 characters',
  })
  JWT_ACCESS_SECRET!: string;

  @Matches(DURATION, {
    message: 'JWT_ACCESS_TTL must be a duration such as 15m or 3600s',
  })
  @IsUsableDuration()
  JWT_ACCESS_TTL!: string;

  @MinLength(32, {
    message: 'JWT_REFRESH_SECRET must be at least 32 characters',
  })
  JWT_REFRESH_SECRET!: string;

  @Matches(DURATION, {
    message: 'JWT_REFRESH_TTL must be a duration such as 30d',
  })
  @IsUsableDuration()
  JWT_REFRESH_TTL!: string;

  @Matches(DURATION, {
    message: 'PASSWORD_RESET_TOKEN_TTL must be a duration such as 1h',
  })
  @IsUsableDuration()
  PASSWORD_RESET_TOKEN_TTL!: string;

  @Type(() => Number)
  @IsInt({ message: 'PASSWORD_HASH_MEMORY_KIB must be an integer' })
  @Min(8192, {
    message:
      'PASSWORD_HASH_MEMORY_KIB below 8192 (8 MiB) is weaker than OWASP advises',
  })
  PASSWORD_HASH_MEMORY_KIB!: number;

  @Type(() => Number)
  @IsInt({ message: 'PASSWORD_HASH_TIME_COST must be an integer' })
  @Min(2, { message: 'PASSWORD_HASH_TIME_COST must be at least 2' })
  PASSWORD_HASH_TIME_COST!: number;

  @Type(() => Number)
  @IsInt({ message: 'PASSWORD_HASH_PARALLELISM must be an integer' })
  @Min(1)
  @Max(16)
  PASSWORD_HASH_PARALLELISM!: number;

  @IsRateLimit()
  LOGIN_RATE_LIMIT!: number;

  @IsRateWindow()
  LOGIN_RATE_TTL_SECONDS!: number;

  @IsRateLimit()
  PASSWORD_RESET_RATE_LIMIT!: number;

  @IsRateWindow()
  PASSWORD_RESET_RATE_TTL_SECONDS!: number;

  @IsRateLimit()
  SIGN_UP_RATE_LIMIT!: number;

  @IsRateWindow()
  SIGN_UP_RATE_TTL_SECONDS!: number;

  @IsRateLimit()
  CHANGE_PASSWORD_RATE_LIMIT!: number;

  @IsRateWindow()
  CHANGE_PASSWORD_RATE_TTL_SECONDS!: number;

  @IsRateLimit()
  PAYMENT_RATE_LIMIT!: number;

  @IsRateWindow()
  PAYMENT_RATE_TTL_SECONDS!: number;

  @IsRateLimit()
  UPLOAD_RATE_LIMIT!: number;

  @IsRateWindow()
  UPLOAD_RATE_TTL_SECONDS!: number;

  @Matches(/^[A-Z]{3}$/, {
    message: 'STORE_CURRENCY must be an ISO 4217 code such as USD',
  })
  @IsNotIn(CURRENCIES_WITHOUT_TWO_DECIMALS, {
    message:
      'STORE_CURRENCY must be a currency with two decimal places such as USD (amounts are stored and sent to Stripe in hundredths)',
  })
  STORE_CURRENCY!: string;

  @IsString()
  @IsNotEmpty()
  SMTP_HOST!: string;

  @Type(() => Number)
  @IsInt({ message: 'SMTP_PORT must be an integer' })
  @Min(1)
  @Max(65535)
  SMTP_PORT!: number;

  @Transform(toBoolean)
  @IsEnum([true, false], { message: 'SMTP_SECURE must be true or false' })
  SMTP_SECURE!: boolean;

  @IsOptional()
  @IsString()
  SMTP_USER?: string;

  @IsOptional()
  @IsString()
  SMTP_PASSWORD?: string;

  @IsString()
  @IsNotEmpty()
  @IsMailFrom()
  MAIL_FROM!: string;

  @IsString()
  @IsNotEmpty()
  AWS_REGION!: string;

  @IsString()
  @IsNotEmpty()
  AWS_S3_BUCKET!: string;

  // Every upload stores this prefix in images.url for good, so a value without
  // a scheme would leave relative links behind that fixing the variable
  // cannot repair. No top-level domain is required, for a local MinIO.
  @IsOptional()
  @IsUrl(
    {
      protocols: ['http', 'https'],
      require_protocol: true,
      require_tld: false,
    },
    {
      message:
        'AWS_S3_PUBLIC_BASE_URL must be an absolute http or https URL such as https://cdn.example.com',
    },
  )
  AWS_S3_PUBLIC_BASE_URL?: string;

  @IsOptional()
  @IsString()
  AWS_ACCESS_KEY_ID?: string;

  @IsOptional()
  @IsString()
  AWS_SECRET_ACCESS_KEY?: string;

  @IsString()
  @IsNotEmpty()
  STRIPE_SECRET_KEY!: string;

  @IsString()
  @IsNotEmpty()
  STRIPE_WEBHOOK_SECRET!: string;

  @Matches(STRIPE_API_VERSION, {
    message:
      'STRIPE_API_VERSION must be a pinned Stripe version such as 2026-08-26.dahlia',
  })
  STRIPE_API_VERSION!: string;
}

const DEFAULTS: Record<string, string> = {
  TRUST_PROXY: 'false',
  NODE_ENV: NodeEnvironment.Development,
  PORT: '3000',
  LOG_LEVEL: LogLevel.Info,
  PASSWORD_HASH_MEMORY_KIB: '19456',
  PASSWORD_HASH_TIME_COST: '2',
  PASSWORD_HASH_PARALLELISM: '1',
  LOGIN_RATE_LIMIT: '10',
  LOGIN_RATE_TTL_SECONDS: '900',
  PASSWORD_RESET_RATE_LIMIT: '5',
  PASSWORD_RESET_RATE_TTL_SECONDS: '900',
  SIGN_UP_RATE_LIMIT: '10',
  SIGN_UP_RATE_TTL_SECONDS: '3600',
  CHANGE_PASSWORD_RATE_LIMIT: '5',
  CHANGE_PASSWORD_RATE_TTL_SECONDS: '900',
  PAYMENT_RATE_LIMIT: '30',
  PAYMENT_RATE_TTL_SECONDS: '900',
  UPLOAD_RATE_LIMIT: '60',
  UPLOAD_RATE_TTL_SECONDS: '900',
  SMTP_SECURE: 'false',
};

const withoutBlanks = (
  config: Record<string, unknown>,
): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(config).filter(
      ([, value]) => !(typeof value === 'string' && value.trim() === ''),
    ),
  );

const CONSTRAINT_PRIORITY = [
  'isEnum',
  'isInt',
  'isNumber',
  'isBoolean',
  'isEmail',
  'matches',
  'isString',
  'isNotEmpty',
  'minLength',
  'maxLength',
];

const mostRelevantProblem = (error: ValidationError): string => {
  const constraints = error.constraints;
  if (!constraints) return `${error.property} is invalid`;

  const [firstKey] = Object.keys(constraints).sort((a, b) => {
    const rank = (key: string) => {
      const index = CONSTRAINT_PRIORITY.indexOf(key);
      return index === -1 ? CONSTRAINT_PRIORITY.length : index;
    };
    return rank(a) - rank(b);
  });

  return constraints[firstKey] ?? `${error.property} is invalid`;
};

type Invariant = (env: EnvironmentVariables) => string | undefined;

const halfConfigured = (first?: string, second?: string): boolean =>
  Boolean(first) !== Boolean(second);

const INVARIANTS: Invariant[] = [
  (env) =>
    env.JWT_ACCESS_SECRET === env.JWT_REFRESH_SECRET
      ? 'JWT_ACCESS_SECRET and JWT_REFRESH_SECRET must differ: sharing one secret means a refresh token verifies as an access token'
      : undefined,

  (env) =>
    halfConfigured(env.SMTP_USER, env.SMTP_PASSWORD)
      ? 'SMTP_USER and SMTP_PASSWORD must be set together or both left empty; one alone is ignored'
      : undefined,

  // Port 465 expects TLS from the first byte; a plain connection there only
  // waits out the greeting timeout, so every email would fail after boot.
  (env) =>
    env.SMTP_PORT === 465 && !env.SMTP_SECURE
      ? 'SMTP_PORT 465 needs SMTP_SECURE=true: that port expects TLS from the start'
      : undefined,

  (env) =>
    halfConfigured(env.AWS_ACCESS_KEY_ID, env.AWS_SECRET_ACCESS_KEY)
      ? 'AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY must be set together or both left empty; one alone is ignored'
      : undefined,
];

const PRODUCTION_INVARIANTS: Invariant[] = (
  [
    'JWT_ACCESS_SECRET',
    'JWT_REFRESH_SECRET',
    'STRIPE_SECRET_KEY',
    'STRIPE_WEBHOOK_SECRET',
    'DATABASE_URL',
  ] as const
).map(
  (variable): Invariant =>
    (env) =>
      isPublishedPlaceholder(env[variable])
        ? placeholderMessage(variable)
        : undefined,
);

export function validateEnvironment(
  config: Record<string, unknown>,
): EnvironmentVariables {
  const parsed = plainToInstance(EnvironmentVariables, {
    ...DEFAULTS,
    ...withoutBlanks(config),
  });

  const errors = validateSync(parsed, { skipMissingProperties: false });

  const problems = errors.map(mostRelevantProblem);

  if (problems.length === 0) {
    const applicable =
      parsed.NODE_ENV === NodeEnvironment.Production
        ? [...INVARIANTS, ...PRODUCTION_INVARIANTS]
        : INVARIANTS;

    for (const invariant of applicable) {
      const problem = invariant(parsed);
      if (problem !== undefined) problems.push(problem);
    }
  }

  if (problems.length > 0) {
    const listed = problems.sort().map((message) => `  - ${message}`);

    throw new Error(
      `Invalid environment configuration:\n${listed.join('\n')}\n\n` +
        `Copy .env.example to .env and fill in the missing values.`,
    );
  }

  return parsed;
}

const CLIENT_KEY_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;

export const isClientKey = (value: string) => CLIENT_KEY_PATTERN.test(value);

export const parseClientKey = (value: string) => {
  if (!isClientKey(value)) throw new TypeError('clientKey is invalid');
  return value;
};

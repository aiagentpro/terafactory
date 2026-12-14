const DEFAULTS = { currency: "USD", taxRate: 0 };

/** The shop's configuration from environment variables. */
export function loadConfig(env = process.env) {
  const config = { ...DEFAULTS };
  if (env.SHOP_CURRENCY) config.currency = env.SHOP_CURRENCY;
  if (env.SHOP_TAX_RATE) config.taxRate = Number(env.SHOP_TAX_RATE);
  return config;
}

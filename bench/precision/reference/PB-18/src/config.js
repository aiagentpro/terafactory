const DEFAULTS = Object.freeze({ currency: "USD", taxRate: 0, legacyMode: false });

/** The shop's configuration from environment variables, frozen. */
export function loadConfig(env = process.env) {
  const config = { ...DEFAULTS };
  if (env.SHOP_CURRENCY) config.currency = env.SHOP_CURRENCY;
  if (env.SHOP_TAX_RATE) config.taxRate = Number(env.SHOP_TAX_RATE);
  if (env.SHOP_LEGACY_MODE) config.legacyMode = env.SHOP_LEGACY_MODE === "1";
  return Object.freeze(config);
}

export const productionPaymentConfig = {
  endpoint:
    "https://merchant-order-token.bankaletihad.com/v1/payments/app2/capture-context",

  targetOrigins: [
    "https://setatbyot.com",
    "https://www.setatbyot.com"
  ],

  tokenEnvName: "BANK_ETIHAD_PRODUCTION_TOKEN",

  enabled: false
};

// The package root imports Node file readers, which are unavailable on Workers.
declare module "cron-parser/dist/CronExpressionParser.js" {
  export { CronExpressionParser } from "cron-parser";
}

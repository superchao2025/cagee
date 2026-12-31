import { BROWSER_LANGUAGE, type Config } from "../config";
import type { Location } from "./geo";

const languages: Record<string, string> = {
  US: "en", GB: "en", CA: "en", AU: "en", NZ: "en", IE: "en", SG: "en", IN: "en", PH: "en", ZA: "en",
  JP: "ja", KR: "ko", TW: "zh", HK: "zh",
  DE: "de", AT: "de", CH: "de", FR: "fr", BE: "nl", NL: "nl",
  SE: "sv", FI: "fi", NO: "nb", DK: "da",
  ES: "es", MX: "es", AR: "es", CL: "es", PT: "pt", BR: "pt",
  IT: "it", PL: "pl", CZ: "cs", RO: "ro", HU: "hu", GR: "el",
  ID: "id", MY: "ms", VN: "vi", IL: "he", TR: "tr", UA: "uk", RU: "ru", AE: "ar", SA: "ar",
};

/** 按出口位置推导时区和系统语言；浏览器语言固定为英文。表外国家保留原系统语言。 */
export function followExit(config: Config, location: Location): Config {
  const next = { ...config, language: BROWSER_LANGUAGE };
  if (config.autoTimezone && location.timezone) next.timezone = location.timezone;
  const language = languages[location.countryCode];
  if (config.autoLanguage && language) {
    next.locale = `${language}_${location.countryCode}.UTF-8`;
  }
  return next;
}

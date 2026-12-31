const CODES =
  "AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW".split(
    " ",
  );

const zhNames = new Intl.DisplayNames(["zh-CN"], { type: "region" });
const enNames = new Intl.DisplayNames(["en"], { type: "region" });

export const countries = CODES.map((code) => ({
  code,
  name: zhNames.of(code) ?? code,
  en: enNames.of(code) ?? code,
}));

const byCode = new Map(countries.map((item) => [item.code, item]));

export function countryLabel(code?: string): string {
  if (!code) return "";
  const item = byCode.get(code.toUpperCase());
  return item ? `${item.name} (${item.code})` : code;
}

export function countryInputValue(code?: string): string {
  if (!code) return "";
  return byCode.get(code.toUpperCase())?.name ?? code;
}

/** 接受国家代码、中文名或英文名。 */
export function parseCountry(raw: string): string {
  const text = raw.trim();
  if (!text) return "";
  const upper = text.toUpperCase();
  if (upper === "CN" || text === "中国" || text === "中国大陆" || text.toLowerCase() === "china") {
    throw new Error("不能锁定中国大陆");
  }
  if (/^[A-Z]{2}$/.test(upper)) {
    if (!byCode.has(upper)) throw new Error(`无法识别国家：${text}`);
    return upper;
  }
  const hit = countries.find((item) => item.name === text || item.en.toLowerCase() === text.toLowerCase() || `${item.name} (${item.code})` === text);
  if (!hit) throw new Error(`无法识别国家：${text}`);
  return hit.code;
}

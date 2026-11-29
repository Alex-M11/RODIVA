// Довідкові дані, потрібні будь-якій установці RODIVA (не демо): джерела й культури з параметрами агрокалендаря,
// довідник-визначник. Кожне число про культуру має джерело з посиланням і дослівну цитату (param_sources);
// статус «чернетка» — доки агроном коледжу не звірить і не затвердить (розділ «Довідники», ТЗ §27.2).
// Дані зібрано й перевірено 10.10.2026: сторінки джерел відкривалися, цитати скопійовано зі сторінок.
// Додаються ідемпотентно: нові записи — ON CONFLICT DO NOTHING; культури, які ніхто не змінював (версія 1,
// чернетка без джерел параметрів — з попередніх версій RODIVA), оновлюються до цих значень. Затверджене й
// змінене агрономом не чіпається.
import type { Queryable } from './pool.js';
import { one, query } from './pool.js';
import { seedGuide } from './seed-guide.js';

/** Джерело навчальних (вигаданих) сортів демо-даних. */
export const CROPS_SOURCE_ID = 'rodiva-edu-crops-2026';
const CHECKED = '2026-10-10';

interface SourceRow {
  id: string;
  title: string;
  publisher: string;
  url: string;
  region: string;
  applicability: string;
  document_date?: string;
}

export const REFERENCE_SOURCES: SourceRow[] = [
  { id: 'usda-fas-wheat-models', title: 'Metadata for Winter/Spring Wheat Growth Stage Models', publisher: 'USDA Foreign Agricultural Service (Crop Explorer)', url: 'https://ipad.fas.usda.gov/cropexplorer/Definitions/csww.htm', region: 'світ (модель моніторингу посівів)', applicability: 'База 0 °C і сума GDD до стиглості пшениці — узагальнена модель, не калібрований для України сорт.' },
  { id: 'udau-hospodarenko-2020', title: 'Господаренко Г. М., Черно О. Д., Новак А. В. Стан росту і розвитку рослин пшениці озимої в осінній період вегетації. Вісник УНУС, 2020, вип. 96(1)', publisher: 'Уманський національний університет садівництва', url: 'https://journal.udau.edu.ua/assets/files/96/96.1/5.pdf', region: 'Україна, Правобережний Лісостеп (Умань)', applicability: 'Тривалість періоду сівба–сходи пшениці озимої у дворічному досліді.', document_date: '2020-01-01' },
  { id: 'vnau-ovcharuk-2025', title: 'Овчарук І. І. Агроекологічне обґрунтування та розробка моделей технологій вирощування сортів пшениці озимої в умовах Лісостепу правобережного (дисертація)', publisher: 'Вінницький національний аграрний університет', url: 'https://vsau.org/assets/images/general/nauka/razovi-radu/dysertatsiia-Ovcharuk-II.pdf', region: 'Україна, Правобережний Лісостеп', applicability: 'Середня загальна тривалість вегетації пшениці озимої.', document_date: '2025-01-01' },
  { id: 'bnau-hahula-2013', title: 'Хахула В. С. Формування продуктивності пшениці озимої м’якої залежно від часу відновлення весняної вегетації в умовах центрального Лісостепу України. Агробіологія, 2013, № 10', publisher: 'Білоцерківський національний аграрний університет', url: 'https://agrobiologiya.btsau.edu.ua/sites/default/files/visnyky/agrobiologiya/hahula_10_2013.pdf', region: 'Україна, Центральний Лісостеп (Київська обл.)', applicability: 'Дати відновлення весняної вегетації озимих.', document_date: '2013-01-01' },
  { id: 'montana-climate-gdd', title: 'Growing Degree Days Calculation', publisher: 'Montana Climate Office, University of Montana', url: 'https://climate.umt.edu/mesonet/ag_tools/gdds/', region: 'США (Монтана)', applicability: 'Базова температура GDD для ячменю.' },
  { id: 'ahdb-barley-establishment', title: 'Establishment in barley: germination and emergence (GS0–GS2)', publisher: 'AHDB (Agriculture and Horticulture Development Board)', url: 'https://ahdb.org.uk/knowledge-library/establishment-in-barley-germination-and-emergence-gs0-gs2', region: 'Велика Британія', applicability: 'Строки сходів ячменю озимого за датою сівби (термічний час 150 °C·діб).' },
  { id: 'llu-balodis-gaile-2011', title: 'Balodis O., Gaile Z. Winter oilseed rape (Brassica napus L.) autumn growth. Research for Rural Development, 2011, vol. 1', publisher: 'Latvia University of Agriculture', url: 'https://llufb.llu.lv/conference/Research-for-Rural-Development/2011/LatviaResearchRuralDevel17th_volume1_6-12.pdf', region: 'Латвія', applicability: 'Базова температура 5 °C для ріпаку озимого.', document_date: '2011-01-01' },
  { id: 'ccc-growth-stages', title: 'Canola growth stages — Canola Encyclopedia', publisher: 'Canola Council of Canada', url: 'https://www.canolacouncil.org/?p=2178', region: 'Канада', applicability: 'Строк від сівби до сходів ріпаку (канола).' },
  { id: 'fibl-organic-rapeseed-2017', title: 'Органічний ріпак (посібник)', publisher: 'FiBL, швейцарсько-український проєкт «Розвиток органічного ринку в Україні»', url: 'https://www.fibl.org/fileadmin/documents/shop/1047-organic-rapeseed-ukraine.pdf', region: 'Україна', applicability: 'Тривалість вегетації ріпаку озимого від сходів до збирання.', document_date: '2017-01-01' },
  { id: 'mip-hudzenko-2016', title: 'Гудзенко В. М., Васильківський С. П. Урожайність ячменю ярого залежно від гідротермічних умов вегетаційного періоду у Центральному Лісостепу України. Агробіологія, 2016, № 2', publisher: 'Миронівський інститут пшениці ім. В. М. Ремесла НААН', url: 'https://agrobiologiya.btsau.edu.ua/sites/default/files/visnyky/agrobiologiya/gudzenko_vasilkivsk_2_2016.pdf', region: 'Україна, Центральний Лісостеп (Миронівка, Київська обл.), 2004–2016', applicability: 'Тривалість періодів сівба–сходи й сівба–дозрівання ячменю ярого за 13 років.', document_date: '2016-01-01' },
  { id: 'umn-barley-guide', title: 'Growth and Development Guide for Spring Barley (AG-FO-2548)', publisher: 'University of Minnesota Extension', url: 'https://conservancy.umn.edu/bitstream/handle/11299/207440/MN2500_AGFO_2548.pdf?sequence=1', region: 'США (Міннесота)', applicability: 'База 40 °F (4,4 °C) і сума GDD до стиглості ячменю ярого.' },
  { id: 'purdue-heat-units', title: 'Nielsen R. L. Heat Unit Concepts Related to Corn Development', publisher: 'Purdue University, Agronomy Department', url: 'https://www.agry.purdue.edu/ext/corn/News/timeless/heatunits.html', region: 'США (Індіана)', applicability: 'База 50 °F (10 °C) для GDD кукурудзи.' },
  { id: 'bnau-hrabovskyi-2014', title: 'Грабовський М. Б., Грабовська Т. О., Образгій С. В. Формування продуктивності гібридів кукурудзи різних груп стиглості під впливом строків сівби. Агробіологія, 2014, № 2', publisher: 'Білоцерківський національний аграрний університет', url: 'https://agrobiologiya.btsau.edu.ua/sites/default/files/visnyky/agrobiologiya/grabovskiy_2_2014.pdf', region: 'Україна, Центральний Лісостеп (Київська обл.)', applicability: 'Строк сівба–сходи кукурудзи залежно від температури ґрунту.', document_date: '2014-01-01' },
  { id: 'fao-maize', title: 'Crop information: Maize', publisher: 'FAO Land & Water', url: 'https://www.fao.org/land-water/databases-and-software/crop-information/maize/en/', region: 'світ', applicability: 'Тривалість вегетації ранніх і середніх сортів кукурудзи на зерно.' },
  { id: 'ndsu-a1995-sunflower', title: 'Sunflower Production Guide (A1995)', publisher: 'NDSU Extension', url: 'https://ndsu.edu/agriculture/sites/default/files/2023-12/a1995.pdf', region: 'США (Північна Дакота)', applicability: 'База 44 °F (6,7 °C), GDD і дні до фізіологічної стиглості соняшнику.' },
  { id: 'nubip-lishchuk-2021', title: 'Ліщук У., Антал Я., Гарбар Л. А. Формування продуктивності гібридів соняшнику (матеріали конференції, 2021)', publisher: 'НУБіП України', url: 'https://dglib.nubip.edu.ua/bitstreams/e52583e5-bee5-4f48-82e9-97a8fa25b757/download', region: 'Україна, Київська обл.', applicability: 'Тривалість періоду сівба–сходи гібридів соняшнику.', document_date: '2021-01-01' },
  { id: 'fao-sunflower', title: 'Crop information: Sunflower', publisher: 'FAO Land & Water', url: 'https://www.fao.org/land-water/databases-and-software/crop-information/sunflower/en/', region: 'світ', applicability: 'Загальна тривалість вегетації соняшнику.' },
  { id: 'ufifas-degree-days', title: 'Fraisse C., Paula-Moraes S. Degree-Days: Growing, Heating, and Cooling (AE428)', publisher: 'UF/IFAS Extension, University of Florida', url: 'https://ask.ifas.ufl.edu/publication/AE428/pdf', region: 'США', applicability: 'Базові температури GDD, зокрема сої (10 °C).' },
  { id: 'ndsu-a1172-soybean', title: 'Soybean Production Field Guide for North Dakota (A1172)', publisher: 'NDSU Extension', url: 'https://www.ag.ndsu.edu/PUBLICATIONS/crops/soybean-production-field-guide-for-north-dakota/a1172.pdf', region: 'США (Північна Дакота)', applicability: 'Строк від сівби до сходів сої.' },
  { id: 'fao-soybean', title: 'Crop information: Soybean', publisher: 'FAO Land & Water', url: 'https://www.fao.org/land-water/databases-and-software/crop-information/soybean/en/', region: 'світ', applicability: 'Загальна тривалість вегетації сої.' },
  { id: 'ndsu-a1922-pulse', title: 'Pulse Crop Production Field Guide for North Dakota (A1922)', publisher: 'NDSU Extension', url: 'https://ndsu.edu/agriculture/node/2385', region: 'США (Північна Дакота)', applicability: 'Сходи й тривалість вегетації гороху польового.' },
  { id: 'osu-processing-peas', title: 'Peas, Processing — Eastern Oregon', publisher: 'Oregon State University', url: 'https://horticulture.oregonstate.edu/oregon-vegetables/peas-processing-eastern-oregon-0', region: 'США (Орегон)', applicability: 'База 40 °F (4,4 °C) для теплових одиниць гороху.' }
];

/** Звідки число: джерело й дослівна цитата; rule — правило самої RODIVA (не агрономічна норма). */
export interface ParamSource {
  source_id?: string;
  quote?: string;
  note?: string;
  rule?: string;
}
type Params = Partial<Record<'base_temp_c' | 'emergence_days' | 'emergence_check_days' | 'scouting_interval_days' | 'veg_days' | 'gdd_required' | 'spring_resume', ParamSource>>;

interface CropRow {
  id: string;
  name: string;
  genitive: string;
  latin: string | null;
  winter: boolean;
  base: number | null;
  emergence: [number, number] | null;
  check: number | null;
  scouting: number | null;
  veg: [number, number] | null;
  gdd: number | null;
  spring: string | null;
  source: string | null;
  note: string | null;
  params: Params;
}

const CHECK_RULE: ParamSource = { rule: 'Контроль сходів — наступного дня після найпізнішого очікуваного строку сходів (правило RODIVA).' };
const SCOUT_RULE: ParamSource = { rule: 'Огляд поля щотижня — правило RODIVA за принципом регулярного моніторингу IPM.', source_id: 'fao-ipm' };
const SPRING_PROXY: ParamSource = {
  source_id: 'bnau-hahula-2013',
  quote: 'за останніх 12 років відростання рослин озимої пшениці весною відмічається 18 березня',
  note: 'Дату визначено для пшениці озимої (Біла Церква); для цієї культури — як наближення, потребує підтвердження агрономом.'
};
const APPROVE = 'Значення з наведених джерел; перед використанням для рішень агроном коледжу звіряє їх і затверджує (ТЗ §27.2).';

export const REFERENCE_CROPS: CropRow[] = [
  {
    id: 'winter_wheat', name: 'Пшениця озима', genitive: 'озимої пшениці', latin: 'Triticum aestivum', winter: true,
    base: 0, emergence: [10, 19], check: 20, scouting: 7, veg: [300, 300], gdd: 1825, spring: '03-18', source: 'vnau-ovcharuk-2025', note: APPROVE,
    params: {
      base_temp_c: { source_id: 'usda-fas-wheat-models', quote: 'subtracting a base temperature of 0-degree Celsius (32-degree Fahrenheit)' },
      emergence_days: { source_id: 'udau-hospodarenko-2020', quote: 'В 2018 році період сівба–сходи тривав 10 діб … Тривалість міжфазного періоду сівба–сходи у 2017 році становила 19 діб.', note: 'Дворічний дослід (Умань), не багаторічна норма.' },
      emergence_check_days: CHECK_RULE,
      scouting_interval_days: SCOUT_RULE,
      veg_days: { source_id: 'vnau-ovcharuk-2025', quote: 'Загальний період вегетації озимої пшениці в середньому становить близько 300 днів.', note: 'Одне середнє значення: вікно збору — ±7 днів навколо нього.' },
      gdd_required: { source_id: 'usda-fas-wheat-models', quote: 'Maturity 250 1825', note: '°C·діб, база 0 °C, від сівби; узагальнена модель, не калібрована для України. RODIVA не рахує дні зимового спокою.' },
      spring_resume: { source_id: 'bnau-hahula-2013', quote: 'за останніх 12 років відростання рослин озимої пшениці весною відмічається 18 березня', note: 'Багаторічна середня — 30 березня; найраніше — 28 лютого, найпізніше — 14 квітня.' }
    }
  },
  {
    id: 'winter_barley', name: 'Ячмінь озимий', genitive: 'озимого ячменю', latin: 'Hordeum vulgare', winter: true,
    base: 0, emergence: [11, 18], check: 19, scouting: 7, veg: null, gdd: null, spring: '03-18', source: 'ahdb-barley-establishment',
    note: 'Тривалості вегетації й суми GDD у перевірених джерелах не знайдено — вікно збору не розраховується, доки агроном не внесе значення з джерелом. ' + APPROVE,
    params: {
      base_temp_c: { source_id: 'montana-climate-gdd', quote: 'defining the lower threshold temperature as 32 °F (0 °C)' },
      emergence_days: { source_id: 'ahdb-barley-establishment', quote: '15 September | 13 | 11 … 15 October | 18 | 15', note: 'Дні до накопичення 150 °C·діб за сівби 15.09–15.10, умови Великої Британії.' },
      emergence_check_days: CHECK_RULE,
      scouting_interval_days: SCOUT_RULE,
      spring_resume: SPRING_PROXY
    }
  },
  {
    id: 'winter_rapeseed', name: 'Ріпак озимий', genitive: 'озимого ріпаку', latin: 'Brassica napus', winter: true,
    base: 5, emergence: [4, 15], check: 16, scouting: 7, veg: [293, 335], gdd: null, spring: '03-18', source: 'fibl-organic-rapeseed-2017', note: APPROVE,
    params: {
      base_temp_c: { source_id: 'llu-balodis-gaile-2011', quote: 'Tbase – base temperature (5 ºC)' },
      emergence_days: { source_id: 'ccc-growth-stages', quote: 'Upon emergence, four to 15 days after seeding, the seedling develops a short … stem.', note: 'Дані для ярої каноли (Канада).' },
      emergence_check_days: CHECK_RULE,
      scouting_interval_days: SCOUT_RULE,
      veg_days: { source_id: 'fibl-organic-rapeseed-2017', quote: 'Вегетаційний період від сходів до збирання становить 289-320 днів.', note: 'Від сівби: 289–320 днів від сходів + 4–15 днів сівба–сходи = 293–335 днів.' },
      spring_resume: SPRING_PROXY
    }
  },
  {
    id: 'spring_barley', name: 'Ячмінь ярий', genitive: 'ярого ячменю', latin: 'Hordeum vulgare', winter: false,
    base: 4.4, emergence: [9, 23], check: 24, scouting: 7, veg: [84, 122], gdd: 1256, spring: null, source: 'mip-hudzenko-2016', note: APPROVE,
    params: {
      base_temp_c: { source_id: 'umn-barley-guide', quote: 'summing the number of degrees above 40° F for each day.', note: '40 °F = 4,4 °C.' },
      emergence_days: { source_id: 'mip-hudzenko-2016', quote: 'Найшвидші сходи (9 діб) отримали у 2009 та 2013 рр. … Найдовше їх очікували у 2011 р. – 23 доби.', note: 'Середнє за 13 років — 13,4 доби.' },
      emergence_check_days: CHECK_RULE,
      scouting_interval_days: SCOUT_RULE,
      veg_days: { source_id: 'mip-hudzenko-2016', quote: 'з крайніми значеннями у ці ж роки – 122 і 84 діб, відповідно.', note: 'Від сівби до дозрівання, Миронівка, 2004–2016.' },
      gdd_required: { source_id: 'umn-barley-guide', quote: 'Maturity (89) 85 2260', note: '2260 °F·діб × 5/9 = 1256 °C·діб (база 4,4 °C), рахується від сходів — прогноз від посіву може бути трохи ранішим.' }
    }
  },
  {
    id: 'maize', name: 'Кукурудза', genitive: 'кукурудзи', latin: 'Zea mays', winter: false,
    base: 10, emergence: [11, 19], check: 20, scouting: 7, veg: [80, 140], gdd: null, spring: null, source: 'fao-maize',
    note: 'Тривалість і сума GDD залежать від гібрида (група ФАО), тому GDD задається для гібрида: у США гібриди потребують ≈ 2500–2800 GDD °F за модифікованим методом 86/50 (Purdue), що не збігається з простим методом RODIVA. ' + APPROVE,
    params: {
      base_temp_c: { source_id: 'purdue-heat-units', quote: 'This Modified GDD method calculates daily accumulation of GDD as the average daily temperature (degrees F) minus 50.', note: '50 °F = 10 °C.' },
      emergence_days: { source_id: 'bnau-hrabovskyi-2014', quote: 'тривалість періоду від сівби до появи сходів за першого строку сівби була 16-19 діб … за третього – 11-12 діб', note: 'За температури ґрунту 6–8 °C — до 19 діб, за 10–12 °C — 11–12 діб.' },
      emergence_check_days: CHECK_RULE,
      scouting_interval_days: SCOUT_RULE,
      veg_days: { source_id: 'fao-maize', quote: 'early grain varieties take 80 to 110 days and medium varieties 110 to 140 days to mature.' }
    }
  },
  {
    id: 'sunflower', name: 'Соняшник', genitive: 'соняшнику', latin: 'Helianthus annuus', winter: false,
    base: 6.7, emergence: [9, 11], check: 12, scouting: 7, veg: [119, 130], gdd: 1283, spring: null, source: 'ndsu-a1995-sunflower', note: APPROVE,
    params: {
      base_temp_c: { source_id: 'ndsu-a1995-sunflower', quote: 'In sunflower, the base temperature of 44 F is used to determine growing degree days (GDD).', note: '44 °F = 6,7 °C.' },
      emergence_days: { source_id: 'nubip-lishchuk-2021', quote: 'Тривалість міжфазного періоду визначалася лише залежно від особливостей гібриду і змінювалася від 9 до 11 діб.' },
      emergence_check_days: CHECK_RULE,
      scouting_interval_days: SCOUT_RULE,
      veg_days: { source_id: 'ndsu-a1995-sunflower', quote: 'R9 Bracts yellow - head back brown 2,310 119', note: '119 днів від сівби до фізіологічної стиглості (NDSU); 130 днів — типовий загальний період за FAO («In the subtropics under irrigation the total growing period is about 130 days»).' },
      gdd_required: { source_id: 'ndsu-a1995-sunflower', quote: 'R9 Bracts yellow - head back brown 2,310 119', note: '2310 °F·діб × 5/9 = 1283 °C·діб (база 6,7 °C) від сівби.' }
    }
  },
  {
    id: 'soybean', name: 'Соя', genitive: 'сої', latin: 'Glycine max', winter: false,
    base: 10, emergence: [5, 15], check: 16, scouting: 7, veg: [100, 130], gdd: null, spring: null, source: 'fao-soybean', note: 'Суми GDD у перевірених джерелах з однозначними одиницями не знайдено. ' + APPROVE,
    params: {
      base_temp_c: { source_id: 'ufifas-degree-days', quote: 'Corn, sweet corn, sorghum, rice, soybeans, beans 50.0 10.0' },
      emergence_days: { source_id: 'ndsu-a1172-soybean', quote: 'Planting to VE 10 5-15', note: 'У середньому 10 днів, межі 5–15.' },
      emergence_check_days: CHECK_RULE,
      scouting_interval_days: SCOUT_RULE,
      veg_days: { source_id: 'fao-soybean', quote: 'The length of the total growing period is 100 to 130 days or more.' }
    }
  },
  {
    id: 'peas', name: 'Горох', genitive: 'гороху', latin: 'Pisum sativum', winter: false,
    base: 4.4, emergence: [10, 14], check: 15, scouting: 7, veg: [80, 100], gdd: null, spring: null, source: 'ndsu-a1922-pulse', note: APPROVE,
    params: {
      base_temp_c: { source_id: 'osu-processing-peas', quote: 'Using a 40 F base, early varieties currently used require about 1200 heat units', note: '40 °F = 4,4 °C.' },
      emergence_days: { source_id: 'ndsu-a1922-pulse', quote: 'Emergence normally takes 10 to 14 days.' },
      emergence_check_days: CHECK_RULE,
      scouting_interval_days: SCOUT_RULE,
      veg_days: { source_id: 'ndsu-a1922-pulse', quote: 'Determinate varieties will flower for a set period and ripen with earlier maturity of 80 to 90 days. … Indeterminate varieties are later in maturity, ranging from 90 to 100 days.' }
    }
  }
];

const COLS = `id, name, name_genitive, latin, is_winter, base_temp_c, emergence_days_min, emergence_days_max, emergence_check_days, scouting_interval_days,
  veg_days_min, veg_days_max, gdd_required, spring_resume, source_id, status, version, review_note, param_sources`;

function cropValues(c: CropRow): unknown[] {
  return [
    c.id, c.name, c.genitive, c.latin, c.winter, c.base, c.emergence?.[0] ?? null, c.emergence?.[1] ?? null, c.check, c.scouting,
    c.veg?.[0] ?? null, c.veg?.[1] ?? null, c.gdd, c.spring, c.source, 'draft', 1, c.note, JSON.stringify(c.params)
  ];
}

export async function ensureReferenceData(db: Queryable): Promise<void> {
  // IPM — спільне джерело визначника й правила регулярних оглядів
  await query(
    `INSERT INTO sources (id, title, publisher, url, document_date, checked_at, owner, region, applicability, version) VALUES
      ('umn-winter-wheat-seeding', 'University of Minnesota Extension. Winter wheat seeding rate and depth', 'University of Minnesota Extension',
        'https://extension.umn.edu/agriculture/crop-production/small-grains/winter-wheat-seeding-rate-and-depth', NULL, '2026-10-01', NULL, 'США (Міннесота)',
        'Принцип розрахунку норми висіву; числові значення не переносяться без перевірки.', 1),
      ('gdd-wikipedia', 'Growing degree-day — формула суми ефективних температур', 'Wikipedia', 'https://en.wikipedia.org/wiki/Growing_degree-day', NULL, '2026-10-01', NULL, NULL,
        'Формула GDD; базові температури культур беруться з довідника.', 1),
      ('fao-ipm', 'FAO. Integrated Pest Management', 'FAO', 'https://www.fao.org/pest-and-pesticide-management/ipm/integrated-pest-management/en', NULL, '2026-10-01', NULL, 'світ', 'Принципи IPM.', 1),
      ('me-pesticide-registry', 'Державний реєстр пестицидів і агрохімікатів, дозволених до використання в Україні', 'Мінекономіки',
        'https://www.me.gov.ua/Documents/Print/b5dbde8a-92ea-4b0e-8710-4cf6634b19e0?lang=uk-UA', '2026-10-01', '2026-10-02', 'Агроном', 'Україна', 'Перевірка чинності препарату.', 1)
     ON CONFLICT (id) DO NOTHING`,
    [],
    db
  );
  for (const s of REFERENCE_SOURCES) {
    await query(
      `INSERT INTO sources (id, title, publisher, url, document_date, checked_at, owner, region, applicability, version)
       VALUES ($1, $2, $3, $4, $5, $6, NULL, $7, $8, 1) ON CONFLICT (id) DO NOTHING`,
      [s.id, s.title, s.publisher, s.url, s.document_date ?? null, CHECKED, s.region, s.applicability],
      db
    );
  }
  for (const c of REFERENCE_CROPS) {
    const vals = cropValues(c);
    await query(`INSERT INTO crops (${COLS}) VALUES (${vals.map((_, i) => `$${i + 1}`).join(', ')}) ON CONFLICT (id) DO NOTHING`, vals, db);
    // незмінені стартові значення попередніх версій RODIVA (без джерел параметрів) — оновлюємо до перевірених
    await query(
      `UPDATE crops SET base_temp_c = $2, emergence_days_min = $3, emergence_days_max = $4, emergence_check_days = $5, scouting_interval_days = $6,
              veg_days_min = $7, veg_days_max = $8, gdd_required = $9, spring_resume = $10, source_id = $11, review_note = $12, param_sources = $13, updated_at = now()
        WHERE id = $1 AND version = 1 AND status = 'draft' AND param_sources IS NULL`,
      [c.id, c.base, c.emergence?.[0] ?? null, c.emergence?.[1] ?? null, c.check, c.scouting, c.veg?.[0] ?? null, c.veg?.[1] ?? null, c.gdd, c.spring, c.source, c.note, JSON.stringify(c.params)],
      db
    );
  }
  await query(
    `INSERT INTO crops (id, name, name_genitive, latin, is_winter, status, version) VALUES ('fallow', 'Пар (без культури)', 'пару', NULL, false, 'reviewed', 1)
     ON CONFLICT (id) DO NOTHING`,
    [],
    db
  );
  await seedGuide(db);
}

/** Чи є в базі довідкові дані (для старту сервера без майстра й для оновлень). */
export async function hasReferenceData(db?: Queryable): Promise<boolean> {
  const r = await one<{ n: number }>('SELECT count(*)::int AS n FROM crops', [], db);
  return (r?.n ?? 0) > 0;
}

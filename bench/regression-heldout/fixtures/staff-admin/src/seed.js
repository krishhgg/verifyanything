// The staff list a new install starts with: 23 people, so the table has three pages.
const people = [
  ["Ann Lee", "ann.lee@example.com", "admin", "2015-03-02", 40],
  ["Bilal Chaudhry", "bilal@example.com", "editor", "2018-07-16", 40],
  ["Carmen Ortiz", "carmen.ortiz@example.com", "editor", "2019-01-07", 32],
  ["Dmitri Volkov", "dmitri@example.com", "viewer", "2021-11-01", 20],
  ["Eun-ji Park", "eunji.park@example.com", "editor", "2017-05-22", 40],
  ["Farah Haddad", "farah@example.com", "viewer", "2022-02-14", 16],
  ["Gustav Berg", "gustav.berg@example.com", "admin", "2012-09-03", 38],
  ["Hana Sato", "hana.sato@example.com", "editor", "2020-04-01", 9],
  ["Ines Duarte", "ines@example.com", "viewer", "2023-06-12", 24],
  ["José Núñez", "jose.nunez@example.com", "editor", "2016-10-10", 40],
  ["Kwame Mensah", "kwame@example.com", "viewer", "2024-01-08", 12],
  ["Liam O'Brien", "liam.obrien@example.com", "editor", "2014-08-25", 45],
  ["Maya Patel", "maya.patel@example.com", "admin", "2011-02-01", 40],
  ["Noah Fischer", "noah@example.com", "viewer", "2025-03-03", 8],
  ["Olga Ivanova", "olga.ivanova@example.com", "editor", "2018-12-03", 36],
  ["Pedro Alves", "pedro@example.com", "viewer", "2022-09-19", 20],
  ["Qiu Lan", "qiu.lan@example.com", "editor", "2019-09-09", 40],
  ["Rosa Martínez", "rosa.martinez@example.com", "viewer", "2021-05-17", 30],
  ["Sven Larsen", "sven@example.com", "editor", "2013-04-15", 40],
  ["Tomás Herrera", "tomas@example.com", "viewer", "2024-07-01", 10],
  ["Uma Reddy", "uma.reddy@example.com", "editor", "2020-10-12", 35],
  ["Victor Okafor", "victor@example.com", "admin", "2010-06-07", 40],
  ["Zoë Adeyemi", "zoe.adeyemi@example.com", "editor", "2023-02-20", 28],
];

export function seed() {
  return people.map(([name, email, role, startDate, hours], i) => ({
    id: `s${String(i + 1).padStart(3, "0")}`,
    name,
    email,
    role,
    startDate,
    hours,
    managerId: role === "admin" || i === 0 ? null : "s001",
    active: true,
    notes: "",
  }));
}

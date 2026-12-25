export function isNonnegativeInteger(value) {
  // Number() 會把空字串、空格和 null 都變成 0，不先擋掉的話，沒填的數量會被當成 0 存進去
  if (value === null || String(value).trim() === "") return false;
  const number = Number(value);
  return Number.isInteger(number) && number >= 0;
}

export function isPositiveInteger(value) {
  return isNonnegativeInteger(value) && Number(value) > 0;
}

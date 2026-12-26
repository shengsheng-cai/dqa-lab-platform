import { expect } from "@playwright/test";

/** 維護頁的一張表，連標題與「+ 新增」一起。 */
export const section = (page, { title }) => page.getByText(title, { exact: true }).locator("../..");

/** 換到別台設備。換過去會先清空表格，所以之後看到的一定是新那台的紀錄。 */
export async function selectDevice(page, device) {
  const button = page.getByRole("button", { name: device, exact: true }).filter({ visible: true });
  await button.click();
  await expect(button).toHaveAttribute("aria-current", "true");
}

/** 在 device 這台開新增表單、填 text 並按儲存。不等結果，回傳那個表單。 */
export async function submitNew(page, form, device) {
  await section(page, form).getByRole("button", { name: "+ 新增" }).click();
  const dialog = page.getByRole("dialog", { name: `新增${form.title} — ${device}` });
  await dialog.getByPlaceholder(form.placeholder, { exact: true }).fill(form.text);
  if (form.kind === "maintenances") await dialog.getByPlaceholder("王工程師").fill("E2E");
  await dialog.getByRole("button", { name: "儲存", exact: true }).click();
  return dialog;
}

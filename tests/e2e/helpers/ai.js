/** 打開 AI 面板、送出一個問題。不等回答，也不管回答是真的還是攔截的。 */
export async function askAi(page, question) {
  await page.getByTitle("AI 諮詢").click();
  await page.getByPlaceholder(/描述你的測試需求/).fill(question);
  await page.getByRole("button", { name: "送出", exact: true }).click();
}

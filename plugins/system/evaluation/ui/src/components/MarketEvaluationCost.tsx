import type { AssessmentCost } from "../../../src/market-assessment-telemetry.js";

type Coverage = { observed_turns: number; total_turns: number };
export function MarketEvaluationCost({ cost, coverage, total, currency }: {
  cost?: AssessmentCost;
  coverage?: Record<"subject" | "judge", Coverage>;
  total?: number;
  currency?: string;
}) {
  const unit = cost?.currency ?? currency;
  const money = (value: number | undefined) => value === undefined ? "未上报"
    : [value.toLocaleString(undefined, value > 0 && value < 0.000001
      ? { notation: "scientific", maximumSignificantDigits: 12 }
      : { maximumSignificantDigits: 12 }), unit].filter(Boolean).join(" ");
  if (!cost) return <p className="market-field-note">费用 {money(total)}</p>;
  const roles = [
    { label: "作答", amount: cost.subject_cost?.amount ?? cost.subject_cost_amount, side: cost.subject_cost, turns: coverage?.subject },
    { label: "裁判", amount: cost.judge_cost?.amount ?? cost.judge_cost_amount, side: cost.judge_cost, turns: coverage?.judge },
  ];
  const hasAnyMoney =
    cost.total_cost_amount !== undefined ||
    total !== undefined ||
    roles.some(role => role.amount !== undefined);
  if (!hasAnyMoney) {
    return (
      <p className="market-field-note">
        费用：当前引擎未返回原生账单金额（系统不按单价估算）
      </p>
    );
  }
  const showRoles = !!coverage || roles.some(role => role.side !== undefined || role.amount !== undefined);
  return <div className="market-field-note">
    {showRoles && roles.map(({ label, amount, side, turns }) => {
      const covered = side?.covered_turns ?? turns?.observed_turns, totalTurns = side?.total_turns ?? turns?.total_turns;
      return <p key={label}>{label}费用 {money(amount)}
        {amount !== undefined && (side?.basis === "adapter_estimated" || cost.pricing_basis === "adapter_estimate") && "（适配器估算）"}
        {covered !== undefined && totalTurns !== undefined && covered < totalTurns && " · 已记录 " + covered + "/" + totalTurns + " 轮"}</p>;
    })}
    <p>本场费用 {money(cost.total_cost_amount ?? total)}
      {cost.total_cost_amount !== undefined && cost.pricing_basis === "adapter_estimate" && "（适配器估算）"}</p>
  </div>;
}

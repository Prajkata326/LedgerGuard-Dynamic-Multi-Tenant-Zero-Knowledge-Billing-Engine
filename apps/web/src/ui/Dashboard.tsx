import { useState } from "react";
import type { FormEvent } from "react";
import { Bar, Line } from "react-chartjs-2";
import { CategoryScale, Chart as ChartJS, Filler, Legend, LinearScale, LineElement, BarElement, PointElement, Tooltip } from "chart.js";

ChartJS.register(CategoryScale, LinearScale, LineElement, BarElement, PointElement, Tooltip, Legend, Filler);

const currencies = ["USD", "EUR", "GBP"];
const fractionDigits = (currency: string) => {
  try { return new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2; }
  catch { return 2; }
};
const money = (value: number, currency: string) => {
  try { return new Intl.NumberFormat("en-US", { style: "currency", currency, maximumFractionDigits: 0 }).format(value); }
  catch { return `${currency} ${value.toFixed(0)}`; }
};
const preciseMoney = (value: number, currency: string) => {
  try { return new Intl.NumberFormat("en-US", { style: "currency", currency }).format(value); }
  catch { return `${currency} ${value.toFixed(2)}`; }
};
const csvCell = (value: string | number) => {
  const text = String(value);
  const safeText = /^[\s]*[=+\-@]/.test(text) ? `'${text}` : text;
  return `"${safeText.replaceAll('"', '""')}"`;
};
type Charge = { id: string; customerId: string; description: string; amountMinor: number; currency: string; createdAt: string };
type Summary = {
  organizationId: string;
  chargeCount: number;
  customerCount: number;
  currencies: { currency: string; chargeCount: number; totalMinor: number }[];
  timeSeries: { bucket: string; chargeCount: number; currencies: Record<string, number> }[];
  recentCharges: Charge[];
};
type ChargePage = { page: number; pages: number; total: number; charges: Charge[] };
type Refund = { id: string; chargeId: string; amountMinor: number; currency: string; reason: string; createdAt: string };
type RefundPage = { page: number; pages: number; total: number; refunds: Refund[] };
type Subscription = { id: string; customerId: string; planName: string; amountMinor: number; currency: string; interval: "month" | "year"; status: "active" | "canceled"; currentPeriodEnd: string; canceledAt: string | null };
type SubscriptionPage = { page: number; pages: number; total: number; subscriptions: Subscription[] };
type Customer = { customerId: string; name: string; email: string; createdAt: string };
type CustomerPage = { page: number; pages: number; total: number; customers: Customer[] };
type Analytics = {
  refunds: { count: number; currencies: { currency: string; count: number; totalMinor: number }[] };
  subscriptions: { activeCount: number; canceledCount: number; commitments: { currency: string; interval: "month" | "year"; count: number; totalMinor: number }[] };
};

function Pagination({ label, page, pages, total, disabled, onPageChange }: {
  label: string;
  page: number;
  pages: number;
  total: number;
  disabled: boolean;
  onPageChange: (page: number) => void;
}) {
  return <div className="history-controls" aria-label={`${label} pagination`}>
    <span>{total.toLocaleString()} records · page {page} of {Math.max(1, pages)}</span>
    <button type="button" className="export-btn" onClick={() => onPageChange(page - 1)} disabled={disabled || page <= 1}>← Previous</button>
    <button type="button" className="export-btn" onClick={() => onPageChange(page + 1)} disabled={disabled || page >= pages}>Next →</button>
  </div>;
}

export function Dashboard() {
  const [period, setPeriod] = useState("7 days");
  const [currency, setCurrency] = useState("USD");
  const [token, setToken] = useState("");
  const [apiStatus, setApiStatus] = useState("Enter a token to load tenant data");
  const [summary, setSummary] = useState<Summary | null>(null);
  const [loading, setLoading] = useState(false);
  const [apiError, setApiError] = useState("");
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyPage, setHistoryPage] = useState<ChargePage | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState("");
  const [subscriptions, setSubscriptions] = useState<SubscriptionPage | null>(null);
  const [subscriptionsLoading, setSubscriptionsLoading] = useState(false);
  const [subscriptionsError, setSubscriptionsError] = useState("");
  const [subscriptionDraft, setSubscriptionDraft] = useState({ customerId: "", planName: "", amountMinor: "", currency: "USD", interval: "month" as "month" | "year" });
  const [subscriptionSaving, setSubscriptionSaving] = useState(false);
  const [subscriptionMessage, setSubscriptionMessage] = useState("");
  const [customers, setCustomers] = useState<CustomerPage | null>(null);
  const [customerDraft, setCustomerDraft] = useState({ name: "", email: "" });
  const [customerSearch, setCustomerSearch] = useState("");
  const [customerBusy, setCustomerBusy] = useState(false);
  const [customerError, setCustomerError] = useState("");
  const [analytics, setAnalytics] = useState<Analytics | null>(null);
  const [refunds, setRefunds] = useState<RefundPage | null>(null);
  const [refundDraft, setRefundDraft] = useState({ chargeId: "", amountMinor: "", reason: "" });
  const [refundBusy, setRefundBusy] = useState(false);
  const [refundError, setRefundError] = useState("");
  const [refundMessage, setRefundMessage] = useState("");
  const labels = summary?.timeSeries.map((point) => period === "24 hours"
    ? new Date(point.bucket).toLocaleTimeString([], { hour: "numeric", hour12: false })
    : new Date(point.bucket).toLocaleDateString([], { month: "short", day: "numeric" })) ?? [];
  const selectedCurrency = summary?.currencies.find((item) => item.currency === currency);
  const currencyOptions = [...new Set([...currencies, ...(summary?.currencies.map((item) => item.currency) ?? [])])];
  const currencyDigits = fractionDigits(currency);
  const divisor = 10 ** currencyDigits;

  const lineData = {
    labels,
    datasets: [
      { label: "Charge volume", data: summary?.timeSeries.map((point) => (point.currencies[currency] ?? 0) / divisor) ?? [], borderColor: "#7c91ff", backgroundColor: "rgba(124,145,255,.12)", fill: true, tension: .4, pointRadius: 0, pointHoverRadius: 5 },
    ],
  };
  const barData = { labels, datasets: [
    { label: "Charges", data: summary?.timeSeries.map((point) => point.chargeCount) ?? [], backgroundColor: "#8292ff", borderRadius: 5, borderSkipped: false },
  ] };
  const options = { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: false }, tooltip: { backgroundColor: "#171f2d", padding: 11, cornerRadius: 8 } }, scales: { x: { grid: { display: false }, border: { display: false }, ticks: { color: "#778397", font: { size: 10 } } }, y: { grid: { color: "rgba(133,148,171,.09)" }, border: { display: false }, ticks: { color: "#778397", font: { size: 10 }, callback: (value: string | number) => money(Number(value), currency) } } } } as const;
  const activityOptions = { ...options, scales: { ...options.scales, y: { ...options.scales.y, ticks: { ...options.scales.y.ticks, callback: (value: string | number) => Number(value).toLocaleString() } } } };

  async function loadSummary(nextPeriod = period) {
    if (!token.trim()) { setApiError("Enter your access token to connect."); return; }
    setLoading(true);
    setApiError("");
    setSummary(null);
    setHistoryPage(null);
    setHistoryOpen(false);
    try {
      const apiPeriod = nextPeriod === "24 hours" ? "24h" : nextPeriod === "30 days" ? "30d" : "7d";
      const response = await fetch(`/v1/billing/summary?period=${apiPeriod}`, { headers: { Authorization: `Bearer ${token.trim()}` } });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error ?? `API returned ${response.status}`);
      setSummary(payload as Summary);
      void loadSubscriptions();
      void loadCustomers();
      void loadRefunds();
      void loadAnalytics(apiPeriod);
      setApiStatus(`Connected · ${(payload as Summary).chargeCount} charges in this period`);
    } catch (error) {
      setApiError(error instanceof Error ? error.message : "Could not connect");
      setApiStatus("Connection failed");
    } finally { setLoading(false); }
  }

  function exportReport() {
    if (!summary) return;
    const rows: (string | number)[][] = [
      ["LedgerGuard billing report"],
      ["Organization", summary.organizationId],
      ["Period", period],
      ["Generated at (UTC)", new Date().toISOString()],
      [],
      ["Summary"],
      ["Charge count", summary.chargeCount],
      ["Unique customers billed", summary.customerCount],
      [],
      ["Currency totals", "Charge count", "Gross amount (minor units)"],
      ...summary.currencies.map((item) => [item.currency, item.chargeCount, item.totalMinor]),
      [],
      ["Daily activity", "Charge count", "Currency", "Gross amount (minor units)"],
      ...summary.timeSeries.flatMap((point) => {
        const totals = Object.entries(point.currencies);
        return totals.length
          ? totals.map(([code, amount]) => [point.bucket, point.chargeCount, code, amount])
          : [[point.bucket, point.chargeCount, "", 0]];
      }),
      [],
      ["Recent charges (up to 8)", "Charge ID", "Customer ID", "Description", "Currency", "Amount (minor units)", "Created at (UTC)"],
      ...summary.recentCharges.map((charge) => ["Charge", charge.id, charge.customerId, charge.description, charge.currency, charge.amountMinor, charge.createdAt]),
    ];
    const csv = `\uFEFF${rows.map((row) => row.map(csvCell).join(",")).join("\r\n")}`;
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    const organization = summary.organizationId.replace(/[^a-z0-9_-]+/gi, "-").replace(/^-+|-+$/g, "") || "tenant";
    link.href = url;
    link.download = `ledgerguard-${organization}-${period.replaceAll(" ", "-")}-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.append(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 0);
  }

  async function loadAnalytics(apiPeriod = period === "24 hours" ? "24h" : period === "30 days" ? "30d" : "7d") {
    if (!token.trim()) return;
    try {
      const response = await fetch(`/v1/billing/analytics?period=${apiPeriod}`, { headers: { Authorization: `Bearer ${token.trim()}` } });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error ?? `API returned ${response.status}`);
      setAnalytics(payload as Analytics);
    } catch {
      setAnalytics(null);
    }
  }

  async function loadChargeHistory(page = 1) {
    if (!token.trim()) { setHistoryError("Connect an access token before viewing charge history."); return; }
    setHistoryLoading(true);
    setHistoryError("");
    try {
      const response = await fetch(`/v1/billing/charges?page=${page}&limit=20`, { headers: { Authorization: `Bearer ${token.trim()}` } });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error ?? `API returned ${response.status}`);
      setHistoryPage(payload as ChargePage);
      setHistoryOpen(true);
    } catch (error) {
      setHistoryError(error instanceof Error ? error.message : "Could not load charge history");
    } finally { setHistoryLoading(false); }
  }

  async function loadSubscriptions(page = 1) {
    if (!token.trim()) return;
    setSubscriptionsLoading(true);
    setSubscriptionsError("");
    try {
      const response = await fetch(`/v1/billing/subscriptions?page=${page}&limit=20`, { headers: { Authorization: `Bearer ${token.trim()}` } });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error ?? `API returned ${response.status}`);
      setSubscriptions(payload as SubscriptionPage);
    } catch (error) {
      setSubscriptionsError(error instanceof Error ? error.message : "Could not load subscriptions");
    } finally { setSubscriptionsLoading(false); }
  }

  async function loadRefunds(page = 1) {
    if (!token.trim()) return;
    setRefundBusy(true);
    setRefundError("");
    try {
      const response = await fetch(`/v1/billing/refunds?page=${page}&limit=20`, { headers: { Authorization: `Bearer ${token.trim()}` } });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error ?? `API returned ${response.status}`);
      setRefunds(payload as RefundPage);
    } catch (error) {
      setRefundError(error instanceof Error ? error.message : "Could not load refunds");
    } finally { setRefundBusy(false); }
  }

  async function saveRefund(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!token.trim()) { setRefundError("Connect an access token before recording a refund."); return; }
    const amountMinor = Number(refundDraft.amountMinor);
    if (!Number.isSafeInteger(amountMinor) || amountMinor < 1) { setRefundError("Enter a positive whole amount in minor currency units."); return; }
    setRefundBusy(true);
    setRefundError("");
    setRefundMessage("");
    try {
      const response = await fetch("/v1/billing/refunds", {
        method: "POST",
        headers: { Authorization: `Bearer ${token.trim()}`, "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
        body: JSON.stringify({ chargeId: refundDraft.chargeId.trim(), amountMinor, ...(refundDraft.reason.trim() ? { reason: refundDraft.reason.trim() } : {}) }),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error ?? `API returned ${response.status}`);
      setRefundDraft({ chargeId: "", amountMinor: "", reason: "" });
      setRefundMessage("Internal refund record created. No payment processor was contacted.");
      await Promise.all([loadRefunds(), loadAnalytics()]);
    } catch (error) {
      setRefundError(error instanceof Error ? error.message : "Could not create refund");
    } finally { setRefundBusy(false); }
  }

  async function loadCustomers(search = customerSearch, page = 1) {
    if (!token.trim()) return;
    setCustomerBusy(true);
    setCustomerError("");
    try {
      const query = new URLSearchParams({ page: String(page), limit: "20" });
      if (search.trim()) query.set("q", search.trim());
      const response = await fetch(`/v1/billing/customers?${query}`, { headers: { Authorization: `Bearer ${token.trim()}` } });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error ?? `API returned ${response.status}`);
      setCustomers(payload as CustomerPage);
    } catch (error) {
      setCustomerError(error instanceof Error ? error.message : "Could not load customers");
    } finally { setCustomerBusy(false); }
  }

  async function saveCustomer(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!token.trim()) { setCustomerError("Connect an access token before creating a customer."); return; }
    setCustomerBusy(true);
    setCustomerError("");
    try {
      const response = await fetch("/v1/billing/customers", {
        method: "POST",
        headers: { Authorization: `Bearer ${token.trim()}`, "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
        body: JSON.stringify(customerDraft),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error ?? `API returned ${response.status}`);
      setCustomerDraft({ name: "", email: "" });
      await loadCustomers();
    } catch (error) {
      setCustomerError(error instanceof Error ? error.message : "Could not create customer");
    } finally { setCustomerBusy(false); }
  }

  async function saveSubscription(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!token.trim()) { setSubscriptionsError("Connect an access token before creating a subscription."); return; }
    const amountMinor = Number(subscriptionDraft.amountMinor);
    if (!Number.isSafeInteger(amountMinor) || amountMinor < 1) { setSubscriptionsError("Enter a positive whole amount in minor currency units."); return; }
    setSubscriptionSaving(true);
    setSubscriptionsError("");
    setSubscriptionMessage("");
    try {
      const response = await fetch("/v1/billing/subscriptions", {
        method: "POST",
        headers: { Authorization: `Bearer ${token.trim()}`, "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
        body: JSON.stringify({ ...subscriptionDraft, amountMinor }),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error ?? `API returned ${response.status}`);
      setSubscriptionDraft({ customerId: "", planName: "", amountMinor: "", currency: subscriptionDraft.currency, interval: subscriptionDraft.interval });
      setSubscriptionMessage("Subscription record created. No payment was collected.");
      await loadSubscriptions();
    } catch (error) {
      setSubscriptionsError(error instanceof Error ? error.message : "Could not create subscription");
    } finally { setSubscriptionSaving(false); }
  }

  async function cancelSubscription(subscription: Subscription) {
    if (!window.confirm(`Cancel ${subscription.planName} for ${subscription.customerId} now? No refund will be issued.`)) return;
    setSubscriptionsError("");
    setSubscriptionMessage("");
    try {
      const response = await fetch(`/v1/billing/subscriptions/${subscription.id}/cancel`, {
        method: "POST", headers: { Authorization: `Bearer ${token.trim()}` },
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error ?? `API returned ${response.status}`);
      setSubscriptionMessage("Subscription canceled. No refund was issued.");
      await loadSubscriptions();
    } catch (error) {
      setSubscriptionsError(error instanceof Error ? error.message : "Could not cancel subscription");
    }
  }

  return <div className="app-shell">
    <aside className="sidebar">
      <a className="brand" href="#overview"><span className="brand-mark"><span>◈</span></span><span>ledger<span className="brand-light">guard</span><small>BILLING INTELLIGENCE</small></span></a>
      <div className="workspace-label">WORKSPACE</div>
      <button className="org-switch"><span className="org-avatar">{summary?.organizationId.slice(0, 1).toUpperCase() ?? "?"}</span><span className="org-copy"><b>{summary?.organizationId ?? "Connect a tenant"}</b><small>{summary ? "Verified organization" : "Awaiting access token"}</small></span><span className="chevron">⌄</span></button>
      <div className="nav-label">GENERAL</div>
      <nav><a className="nav-item active" href="#overview"><span>◫</span>Overview</a><a className="nav-item" href="#transactions"><span>⇄</span>Transactions</a><a className="nav-item" href="#customers"><span>♙</span>Customers</a><a className="nav-item" href="#refunds"><span>↩</span>Refunds</a><a className="nav-item" href="#analytics"><span>▤</span>Analytics</a></nav>
      <div className="nav-label manage-label">MANAGE</div>
      <nav><a className="nav-item" href="#subscriptions"><span>▧</span>Subscriptions</a><a className="nav-item" href="#developers"><span>⌘</span>Developers</a></nav>
      <div className="sidebar-bottom"><div className="help-card"><div className="help-icon">✳</div><b>Tenant billing</b><p>Summary is scoped to the verified organization.</p><a href="#developers">API details <span>↗</span></a></div><a className="nav-item" href="#settings"><span>⚙</span>Settings</a><div className="profile"><div className="profile-avatar">LG</div><div className="profile-copy"><b>LedgerGuard</b><small>Billing dashboard</small></div></div></div>
    </aside>
    <main className="main-content" id="overview">
      <header className="topbar"><div className="breadcrumbs">Workspace <span>/</span> <b>Overview</b></div><div className="top-actions"><button className="icon-btn" aria-label="Search">⌕</button><button className="icon-btn notification" aria-label="Notifications">♧<i /></button><div className="top-divider"/><span className="help-link">Help center ↗</span></div></header>
      <section className="content-wrap">
        <div className="welcome-row"><div><div className="eyebrow"><span className="live-dot"/> YOUR BUSINESS AT A GLANCE</div><h1>Billing overview <span className="wave">✦</span></h1><p className="subtitle">Tenant billing activity for the selected period.</p></div><div className="header-controls"><select value={period} onChange={(e) => { setPeriod(e.target.value); if (summary) void loadSummary(e.target.value); }} aria-label="Reporting period"><option>24 hours</option><option>7 days</option><option>30 days</option></select><button className="export-btn" onClick={exportReport} disabled={!summary} title={summary ? "Download the selected-period report as CSV" : "Connect to load a report first"}><span>↓</span> Export CSV</button></div></div>
        <div className="stat-grid">
          <article className="stat-card"><div className="stat-top"><span>GROSS VOLUME · {currency}</span><span className="stat-icon purple">↗</span></div><div className="stat-value">{selectedCurrency ? preciseMoney(selectedCurrency.totalMinor / divisor, currency) : "—"}</div><div className="stat-foot"><span>{selectedCurrency ? `${selectedCurrency.chargeCount} charges` : "No charges in this currency"}</span></div></article>
          <article className="stat-card"><div className="stat-top"><span>CHARGES</span><span className="stat-icon green">✓</span></div><div className="stat-value">{summary?.chargeCount.toLocaleString() ?? "—"}</div><div className="stat-foot"><span>Recorded during this period</span></div></article>
          <article className="stat-card"><div className="stat-top"><span>CUSTOMERS BILLED</span><span className="stat-icon amber">♙</span></div><div className="stat-value">{summary?.customerCount.toLocaleString() ?? "—"}</div><div className="stat-foot"><span>Unique customer IDs</span></div></article>
          <article className="stat-card"><div className="stat-top"><span>REPORTING PERIOD</span><span className="stat-icon cyan">◷</span></div><div className="stat-value">{summary ? period : "—"}</div><div className="stat-foot"><span>{summary ? `Updated ${new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}` : "Connect to load live data"}</span></div></article>
        </div>
        <div className="chart-grid">
          <section className="panel revenue-panel"><div className="panel-heading"><div><h2>Charge volume</h2><p>Recorded charges by time</p></div><select value={currency} onChange={(e) => setCurrency(e.target.value)} aria-label="Currency">{currencyOptions.map((code) => <option key={code}>{code}</option>)}</select></div><div className="revenue-total">{selectedCurrency ? preciseMoney(selectedCurrency.totalMinor / divisor, currency) : "—"}</div><div className="chart-legend"><span><i className="legend-dot captured"/>Volume ({currency})</span></div><div className="line-chart">{summary && selectedCurrency ? <Line data={lineData} options={options}/> : <p className="empty-state">{summary ? `No ${currency} charges during this period.` : "Connect with an authorized token to view tenant billing data."}</p>}</div></section>
          <section className="panel mix-panel"><div className="panel-heading"><div><h2>Tenant currencies</h2><p>Volume recorded in this period</p></div></div><div className="currency-breakdown">{summary?.currencies.length ? summary.currencies.map((item) => <div key={item.currency}><span>{item.currency}</span><b>{preciseMoney(item.totalMinor / (10 ** fractionDigits(item.currency)), item.currency)}</b><small>{item.chargeCount} charges</small></div>) : <p className="empty-state">Currency totals will appear after connecting.</p>}</div></section>
        </div>
        <div className="lower-grid">
          <section className="panel payments-panel" id="transactions"><div className="panel-heading"><div><h2>Charge activity</h2><p>Charges recorded over the selected period</p></div></div><div className="bar-chart">{summary ? <Bar data={barData} options={activityOptions}/> : <p className="empty-state">Connect to view activity.</p>}</div><div className="activity-foot"><span><i className="legend-dot captured"/> Charges <b>{summary?.chargeCount.toLocaleString() ?? "—"}</b></span><span className="activity-rate">Customers billed <b>{summary?.customerCount.toLocaleString() ?? "—"}</b></span></div></section>
          <section className="panel transactions-panel"><div className="panel-heading"><div><h2>Recent charges</h2><p>Latest charge records for this tenant</p></div><button className="view-link" onClick={() => void loadChargeHistory(1)} disabled={historyLoading}>{historyLoading ? "Loading…" : "View all →"}</button></div><div className="transaction-list">{summary?.recentCharges.length ? summary.recentCharges.map((charge) => <div className="transaction-row" key={charge.id}><div className="transaction-icon ti-purple">↗</div><div className="transaction-copy"><b>{charge.description || "Charge"}</b><small>{charge.customerId} · {new Date(charge.createdAt).toLocaleString()}</small></div><div className="transaction-amount"><b>{preciseMoney(charge.amountMinor / (10 ** fractionDigits(charge.currency)), charge.currency)}</b><small className="status paid">● Recorded</small></div></div>) : <p className="empty-state">Recent charges will appear here after connecting.</p>}</div></section>
        </div>
        <section className="panel subscriptions-panel" id="customers"><div className="panel-heading"><div><h2>Customers</h2><p>Tenant customer records</p></div><button className="view-link" onClick={() => void loadCustomers()} disabled={customerBusy}>{customerBusy ? "Loading…" : "Refresh"}</button></div>
          <form className="subscription-form" onSubmit={(event) => { event.preventDefault(); void loadCustomers(customerSearch); }}><input type="search" maxLength={160} value={customerSearch} onChange={(event) => setCustomerSearch(event.target.value)} placeholder="Search name or email" aria-label="Search customers"/><button type="submit" disabled={customerBusy || !token.trim()}>{customerBusy ? "Searching…" : "Search"}</button></form>
          <form className="subscription-form" onSubmit={(event) => void saveCustomer(event)}><input required maxLength={160} value={customerDraft.name} onChange={(event) => setCustomerDraft({ ...customerDraft, name: event.target.value })} placeholder="Customer name" aria-label="Customer name"/><input required type="email" maxLength={254} value={customerDraft.email} onChange={(event) => setCustomerDraft({ ...customerDraft, email: event.target.value })} placeholder="Email address" aria-label="Email address"/><button disabled={customerBusy || !token.trim()}>{customerBusy ? "Saving…" : "Add customer"}</button></form>
          {customerError && <p className="history-error" role="alert">{customerError}</p>}
          <div className="transaction-list">{customers?.customers.length ? customers.customers.map((customer) => <div className="transaction-row" key={customer.customerId}><div className="transaction-icon ti-green">♙</div><div className="transaction-copy"><b>{customer.name}</b><small>{customer.email}</small></div><div className="transaction-amount"><small>{customer.customerId}</small></div></div>) : <p className="empty-state">{customerBusy ? "Loading customers…" : "No customers loaded yet."}</p>}</div>
            {customers && <Pagination label="Customers" page={customers.page} pages={customers.pages} total={customers.total} disabled={customerBusy} onPageChange={(nextPage) => void loadCustomers(customerSearch, nextPage)}/>}
        </section>        <section className="panel subscriptions-panel" id="analytics"><div className="panel-heading"><div><h2>Billing analytics</h2><p>Refund records for this period · active subscription commitments</p></div><button className="view-link" onClick={() => void loadAnalytics(period === "24 hours" ? "24h" : period === "30 days" ? "30d" : "7d")}>Refresh</button></div>
          {analytics ? <div className="currency-breakdown">
            <div><span>Internal refunds</span><b>{analytics.refunds.count.toLocaleString()} records</b><small>{analytics.refunds.currencies.length ? analytics.refunds.currencies.map((item) => `${preciseMoney(item.totalMinor / (10 ** fractionDigits(item.currency)), item.currency)} · ${item.count} ${item.count === 1 ? "refund" : "refunds"}`).join("  /  ") : "No refunds recorded in this period"}</small></div>
            <div><span>Active subscriptions</span><b>{analytics.subscriptions.activeCount.toLocaleString()}</b><small>{analytics.subscriptions.commitments.length ? analytics.subscriptions.commitments.map((item) => `${preciseMoney(item.totalMinor / (10 ** fractionDigits(item.currency)), item.currency)} ${item.interval === "month" ? "per month" : "per year"} · ${item.count} ${item.count === 1 ? "subscription" : "subscriptions"}`).join("  /  ") : "No active subscription records"}</small></div>
            <div><span>Canceled subscriptions</span><b>{analytics.subscriptions.canceledCount.toLocaleString()}</b><small>Internal records marked canceled</small></div>
          </div> : <p className="empty-state">Connect to load refund and subscription analytics.</p>}
          <p className="analytics-note">Refunds and subscriptions are internal records; no processor collection status is included.</p>
        </section>
        <section className="panel subscriptions-panel" id="refunds"><div className="panel-heading"><div><h2>Refund records</h2><p>Internal accounting entries · no processor execution</p></div><button className="view-link" onClick={() => void loadRefunds()} disabled={refundBusy}>{refundBusy ? "Loading…" : "Refresh"}</button></div>
          <form className="subscription-form refund-form" onSubmit={(event) => void saveRefund(event)}><input required maxLength={24} pattern="[a-fA-F0-9]{24}" value={refundDraft.chargeId} onChange={(event) => setRefundDraft({ ...refundDraft, chargeId: event.target.value })} placeholder="Charge ID (24 hex characters)" aria-label="Charge ID"/><input required type="number" min="1" max="100000000" step="1" value={refundDraft.amountMinor} onChange={(event) => setRefundDraft({ ...refundDraft, amountMinor: event.target.value })} placeholder="Amount in minor units" aria-label="Refund amount in minor currency units"/><input maxLength={300} value={refundDraft.reason} onChange={(event) => setRefundDraft({ ...refundDraft, reason: event.target.value })} placeholder="Reason (optional)" aria-label="Refund reason"/><button disabled={refundBusy || !token.trim()}>{refundBusy ? "Saving…" : "Record refund"}</button></form>
          {refundError && <p className="history-error" role="alert">{refundError}</p>}{refundMessage && <p className="subscription-message" role="status">{refundMessage}</p>}
          <div className="transaction-list">{refunds?.refunds.length ? refunds.refunds.map((refund) => <div className="transaction-row" key={refund.id}><div className="transaction-icon ti-amber">↩</div><div className="transaction-copy"><b>{preciseMoney(refund.amountMinor / (10 ** fractionDigits(refund.currency)), refund.currency)}</b><small>Charge {refund.chargeId} · {new Date(refund.createdAt).toLocaleString()}</small></div><div className="transaction-amount"><small>{refund.reason || "No reason provided"}</small></div></div>) : <p className="empty-state">{refundBusy ? "Loading refund records…" : "No refund records loaded yet."}</p>}</div>
          {refunds && <Pagination label="Refunds" page={refunds.page} pages={refunds.pages} total={refunds.total} disabled={refundBusy} onPageChange={(nextPage) => void loadRefunds(nextPage)}/>}
        </section>
        <section className="panel subscriptions-panel" id="subscriptions"><div className="panel-heading"><div><h2>Subscriptions</h2><p>Tenant subscription records · no payment collection</p></div><button className="view-link" onClick={() => void loadSubscriptions()} disabled={subscriptionsLoading}>{subscriptionsLoading ? "Loading…" : "Refresh"}</button></div>
          <form className="subscription-form" onSubmit={(event) => void saveSubscription(event)}><input required maxLength={120} value={subscriptionDraft.customerId} onChange={(event) => setSubscriptionDraft({ ...subscriptionDraft, customerId: event.target.value })} placeholder="Customer ID" aria-label="Customer ID"/><input required maxLength={120} value={subscriptionDraft.planName} onChange={(event) => setSubscriptionDraft({ ...subscriptionDraft, planName: event.target.value })} placeholder="Plan name" aria-label="Plan name"/><input required type="number" min="1" step="1" value={subscriptionDraft.amountMinor} onChange={(event) => setSubscriptionDraft({ ...subscriptionDraft, amountMinor: event.target.value })} placeholder="Amount in minor units" aria-label="Amount in minor currency units"/><select value={subscriptionDraft.currency} onChange={(event) => setSubscriptionDraft({ ...subscriptionDraft, currency: event.target.value })} aria-label="Subscription currency">{currencyOptions.map((code) => <option key={code}>{code}</option>)}</select><select value={subscriptionDraft.interval} onChange={(event) => setSubscriptionDraft({ ...subscriptionDraft, interval: event.target.value as "month" | "year" })} aria-label="Billing interval"><option value="month">Monthly</option><option value="year">Yearly</option></select><button disabled={subscriptionSaving || !token.trim()}>{subscriptionSaving ? "Saving…" : "Add subscription"}</button></form>
          {subscriptionsError && <p className="history-error" role="alert">{subscriptionsError}</p>}{subscriptionMessage && <p className="subscription-message" role="status">{subscriptionMessage}</p>}
          <div className="transaction-list">{subscriptions?.subscriptions.length ? subscriptions.subscriptions.map((subscription) => <div className="transaction-row" key={subscription.id}><div className={`transaction-icon ${subscription.status === "active" ? "ti-green" : "ti-amber"}`}>{subscription.status === "active" ? "↻" : "✓"}</div><div className="transaction-copy"><b>{subscription.planName}</b><small>{subscription.customerId} · {subscription.interval === "month" ? "Monthly" : "Yearly"} · period ends {new Date(subscription.currentPeriodEnd).toLocaleDateString()}</small></div><div className="transaction-amount"><b>{preciseMoney(subscription.amountMinor / (10 ** fractionDigits(subscription.currency)), subscription.currency)}</b><small className={subscription.status === "active" ? "status paid" : "status"}>{subscription.status}</small></div>{subscription.status === "active" && <button className="view-link subscription-cancel" onClick={() => void cancelSubscription(subscription)}>Cancel</button>}</div>) : <p className="empty-state">{subscriptionsLoading ? "Loading subscriptions…" : "No subscriptions loaded yet."}</p>}</div>
          {subscriptions && <Pagination label="Subscriptions" page={subscriptions.page} pages={subscriptions.pages} total={subscriptions.total} disabled={subscriptionsLoading} onPageChange={(nextPage) => void loadSubscriptions(nextPage)}/>}
        </section>
        {historyOpen && <section className="panel history-panel" id="charge-history"><div className="panel-heading"><div><h2>Charge history</h2><p>{historyPage?.total.toLocaleString() ?? 0} tenant charge records</p></div><button className="view-link" onClick={() => setHistoryOpen(false)}>Close</button></div>{historyError && <p className="history-error" role="alert">{historyError}</p>}<div className="transaction-list">{historyPage?.charges.length ? historyPage.charges.map((charge) => <div className="transaction-row" key={charge.id}><div className="transaction-icon ti-purple">↗</div><div className="transaction-copy"><b>{charge.description || "Charge"}</b><small>{charge.customerId} · {new Date(charge.createdAt).toLocaleString()}</small></div><div className="transaction-amount"><b>{preciseMoney(charge.amountMinor / (10 ** fractionDigits(charge.currency)), charge.currency)}</b><small className="status paid">● Recorded</small></div></div>) : <p className="empty-state">{historyLoading ? "Loading charges…" : "No charges recorded yet."}</p>}</div>{historyPage && <div className="history-controls"><button className="export-btn" onClick={() => void loadChargeHistory(historyPage.page - 1)} disabled={historyLoading || historyPage.page <= 1}>← Previous</button><span>Page {historyPage.page} of {Math.max(1, historyPage.pages)}</span><button className="export-btn" onClick={() => void loadChargeHistory(historyPage.page + 1)} disabled={historyLoading || historyPage.page >= historyPage.pages}>Next →</button></div>}</section>}
        <section className="api-strip"><div><span className="api-icon">⌘</span><div><b>API connection</b><small>Connect this dashboard to live tenant analytics</small></div></div><form className="api-connect" onSubmit={(event) => { event.preventDefault(); void loadSummary(); }}><input type="password" value={token} onChange={(e) => { setToken(e.target.value); setSummary(null); setHistoryPage(null); setHistoryOpen(false); setSubscriptions(null); setCustomers(null); setRefunds(null); setAnalytics(null); setApiError(""); setHistoryError(""); setSubscriptionsError(""); setCustomerError(""); setRefundError(""); setApiStatus("Token changed · reconnect to reload tenant data"); }} placeholder="Paste RS256 access token" aria-label="API access token" autoComplete="off"/><button disabled={loading}>{loading ? "Connecting…" : "Connect"}</button><span className={`api-status${apiError ? " api-status-error" : ""}`}><i/> {apiStatus}</span>{apiError && <small className="api-error" role="alert">{apiError}</small>}</form></section>
        <footer className="footer"><span>© 2025 LedgerGuard, Inc.</span><div><a href="#status">System status <i/> Operational</a><a href="#privacy">Privacy</a><a href="#terms">Terms</a></div><span>Built for better business <b>✦</b></span></footer>
      </section>
    </main>
  </div>;
}

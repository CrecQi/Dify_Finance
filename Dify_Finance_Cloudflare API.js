/**
 * 个人记账与工作记录 API
 * Dify → Cloudflare Worker → 飞书多维表格 (Feishu Bitable)
 * 支持单笔和批量记账
 */

const ALLOWED_CATEGORIES = [
  '购物', '餐饮', '工资收入', '居家', '人情', '运动', '旅游医疗', '其他',
  '交通', '学习', '娱乐', '其他收入', '约会', '婚礼', '带报销', '测试', '已报销', '感情支持'
];

const ALLOWED_CURRENCIES = [
  'CNY', 'USD', 'EUR', 'GBP', 'JPY', 'HKD', 'SGD', 'AUD', 'CAD',
  'CHF', 'KRW', 'TWD', 'MYR', 'THB', 'NZD', 'SEK', 'NOK', 'DKK'
];

const ALLOWED_CASH_FLOWS = ['支出', '收入'];

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-api-key',
    };
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders });
    }
    if (path === '/health' && request.method === 'GET') {
      return jsonResponse({ status: 'ok' }, 200, corsHeaders);
    }
    if (path === '/v1/expenses' && request.method === 'POST') {
      return handleExpense(request, env, corsHeaders);
    }
    return jsonResponse({ success: false, message: '未找到该路径' }, 404, corsHeaders);
  }
};

async function handleExpense(request, env, corsHeaders) {
  if (!env.API_KEY) {
    return jsonResponse({ success: false, message: '服务端尚未配置 API_KEY 密钥' }, 500, corsHeaders);
  }
  const authHeader = request.headers.get('Authorization') || '';
  const xApiKey = request.headers.get('x-api-key') || '';
  let providedKey = '';
  if (xApiKey) { providedKey = xApiKey; }
  else if (authHeader.startsWith('Bearer ')) { providedKey = authHeader.slice(7); }
  if (!providedKey || providedKey !== env.API_KEY) {
    return jsonResponse({ success: false, message: '认证失败：API Key 无效' }, 401, corsHeaders);
  }
  let body;
  try { body = await request.json(); }
  catch { return jsonResponse({ success: false, message: '请求体不是有效的 JSON 格式' }, 400, corsHeaders); }
  let transactions;
  if (Array.isArray(body.transactions)) {
    transactions = body.transactions;
  } else {
    transactions = [body];
  }
  if (transactions.length === 0) {
    return jsonResponse({ success: false, message: 'transactions 数组不能为空' }, 400, corsHeaders);
  }
  const validationErrors = [];
  for (let i = 0; i < transactions.length; i++) {
    const err = validateTransaction(transactions[i], i);
    if (err) validationErrors.push(err);
  }
  if (validationErrors.length > 0) {
    return jsonResponse({ success: false, message: '验证失败', errors: validationErrors }, 400, corsHeaders);
  }
  let accessToken;
  try {
    accessToken = await getFeishuToken(env);
  } catch (err) {
    return jsonResponse({ success: false, message: '写入飞书失败', error_detail: err.message, feishu_code: err.feishu_code || null, feishu_msg: err.feishu_msg || null, step: 'get_token' }, 502, corsHeaders);
  }
  let expenseIds;
  try {
    expenseIds = await generateExpenseIds(env, accessToken, transactions);
  } catch (err) {
    return jsonResponse({ success: false, message: '生成收支ID失败', error_detail: err.message, feishu_code: err.feishu_code || null, feishu_msg: err.feishu_msg || null, step: err.step || 'generate_ids' }, 502, corsHeaders);
  }
  const results = [];
  let allSuccess = true;
  for (let i = 0; i < transactions.length; i++) {
    const tx = transactions[i];
    const expenseId = expenseIds[i];
    try {
      const recordId = await createFeishuRecord(env, accessToken, tx, expenseId);
      results.push({ index: i, success: true, 收支ID: expenseId, record_id: recordId });
    } catch (err) {
      allSuccess = false;
      results.push({ index: i, success: false, 收支ID: expenseId, record_id: null, error: '写入飞书失败', feishu_code: err.feishu_code || null, feishu_msg: err.feishu_msg || null });
    }
  }
  if (allSuccess) {
    return jsonResponse({ success: true, message: '记账成功', count: results.length, results: results }, 200, corsHeaders);
  } else {
    return jsonResponse({ success: false, message: '部分写入失败', count: results.length, results: results }, 200, corsHeaders);
  }
}

function validateTransaction(tx, index) {
  if (!tx || typeof tx !== 'object') {
    return { index, message: '交易数据格式无效' };
  }
  const { date, category, amount, currency, rmb_amount, cash_flow, description } = tx;
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return { index, message: '字段 date 格式应为 YYYY-MM-DD，例如 2026-08-16' };
  }
  if (!category || !ALLOWED_CATEGORIES.includes(category)) {
    return { index, message: '分类无效。允许的分类：' + ALLOWED_CATEGORIES.join('、') };
  }
  if (typeof amount !== 'number' || isNaN(amount) || amount <= 0) {
    return { index, message: '字段 amount 应为大于 0 的数字' };
  }
  if (!currency || !ALLOWED_CURRENCIES.includes(currency)) {
    return { index, message: '币种无效。允许的币种：' + ALLOWED_CURRENCIES.join('、') };
  }
  if (rmb_amount !== undefined && rmb_amount !== null) {
    if (typeof rmb_amount !== 'number' || isNaN(rmb_amount) || rmb_amount < 0) {
      return { index, message: '字段 rmb_amount 应为大于等于 0 的数字' };
    }
  }
  if (!cash_flow || !ALLOWED_CASH_FLOWS.includes(cash_flow)) {
    return { index, message: '字段 cash_flow 应为支出或收入' };
  }
  if (description !== undefined && description !== null && typeof description !== 'string') {
    return { index, message: '字段 description 应为字符串' };
  }
  return null;
}

async function getFeishuToken(env) {
  const tokenResp = await fetch('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ app_id: env.FEISHU_APP_ID, app_secret: env.FEISHU_APP_SECRET })
  });
  const tokenData = await tokenResp.json();
  if (tokenData.code !== 0) {
    const err = new Error('token_failed');
    err.feishu_code = tokenData.code;
    err.feishu_msg = tokenData.msg;
    throw err;
  }
  return tokenData.tenant_access_token;
}

async function generateExpenseIds(env, accessToken, transactions) {
  const allExistingIds = await queryAllExpenseIds(env, accessToken);
  const uniqueDates = [...new Set(transactions.map(tx => tx.date))];
  const maxSeqByDate = {};
  for (const date of uniqueDates) {
    const prefix = date.replace(/-/g, '');
    maxSeqByDate[date] = 0;
    for (const id of allExistingIds) {
      const match = id.match(new RegExp('^' + prefix + '-(\\d+)$'));
      if (match) {
        const seq = parseInt(match[1], 10);
        if (seq > maxSeqByDate[date]) maxSeqByDate[date] = seq;
      }
    }
  }
  const expenseIds = [];
  for (const tx of transactions) {
    maxSeqByDate[tx.date] = (maxSeqByDate[tx.date] || 0) + 1;
    const prefix = tx.date.replace(/-/g, '');
    const seq = String(maxSeqByDate[tx.date]).padStart(3, '0');
    expenseIds.push(prefix + '-' + seq);
  }
  return expenseIds;
}

async function queryAllExpenseIds(env, accessToken) {
  const allIds = [];
  let pageToken = null;
  let hasMore = true;
  while (hasMore) {
    let url = 'https://open.feishu.cn/open-apis/bitable/v1/apps/' + env.FEISHU_APP_TOKEN + '/tables/' + env.FEISHU_TABLE_ID + '/records?page_size=500';
    if (pageToken) {
      url += '&page_token=' + encodeURIComponent(pageToken);
    }
    const resp = await fetch(url, { headers: { 'Authorization': 'Bearer ' + accessToken } });
    const data = await resp.json();
    if (data.code !== 0) {
      const err = new Error('query_failed');
      err.feishu_code = data.code;
      err.feishu_msg = data.msg;
      err.step = 'query_records';
      throw err;
    }
    const items = data.data.items || [];
    for (const item of items) {
      const id = item.fields['收支ID'];
      if (typeof id === 'string' && id.length > 0) {
        allIds.push(id);
      }
    }
    hasMore = data.data.has_more;
    pageToken = data.data.page_token;
  }
  return allIds;
}

async function createFeishuRecord(env, accessToken, data, expenseId) {
  const dateTimestamp = new Date(data.date + 'T00:00:00+08:00').getTime();
  const fields = {
    '收支ID': expenseId,
    '时间': dateTimestamp,
    '分类': [data.category],
    '金额': data.amount,
    '币种': data.currency,
    '备注': data.description || ''
  };
  if (data.rmb_amount !== undefined && data.rmb_amount !== null) {
    fields['人民币'] = data.rmb_amount;
  }
  const recordResp = await fetch(
    'https://open.feishu.cn/open-apis/bitable/v1/apps/' + env.FEISHU_APP_TOKEN + '/tables/' + env.FEISHU_TABLE_ID + '/records',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + accessToken },
      body: JSON.stringify({ fields })
    }
  );
  const recordData = await recordResp.json();
  if (recordData.code !== 0) {
    const err = new Error('record_failed');
    err.feishu_code = recordData.code;
    err.feishu_msg = recordData.msg;
    throw err;
  }
  return recordData.data.record.record_id;
}

function jsonResponse(obj, status, corsHeaders) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders }
  });
}

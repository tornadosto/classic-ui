/* eslint-disable no-console */
import { toWei, fromWei, toBN } from 'web3-utils'
import { TornadoFeeOracleV4, TornadoFeeOracleV5 } from '@tornado/tornado-oracles'
import { isGlamsterdamRelayer, parseNotePool } from '@/utils'

const LEGACY_MAINNET_V4_ORACLE_OPTIONS = { withdrawalGasLimit: 550000, minPriority: 3 }
const oracleCache = new Map()
let feeCalcRequestId = 0

function getOracleForVersion({ netId, rpcUrl, gasPrices, relayerVersion }) {
  const isMainnet = Number(netId) === 1
  const isUpgraded = isGlamsterdamRelayer(relayerVersion)
  const key = `${netId}:${rpcUrl}:${isMainnet ? (isUpgraded ? 'g' : 'l') : 'v5'}`
  if (!oracleCache.has(key)) {
    const options = isUpgraded ? undefined : LEGACY_MAINNET_V4_ORACLE_OPTIONS
    const oracle = isMainnet
      ? new TornadoFeeOracleV4(netId, rpcUrl, gasPrices, options)
      : new TornadoFeeOracleV5(netId, rpcUrl, gasPrices)
    if (oracleCache.size >= 8) oracleCache.delete(oracleCache.keys().next().value)
    oracleCache.set(key, oracle)
  }
  return oracleCache.get(key)
}

function resolveQuoteInstance({ rootState, netId, currency, amount }) {
  if (currency && amount) return { currency, amount }
  const notePool = parseNotePool(rootState.application?.withdrawNote)
  if (notePool && notePool.netId === Number(netId)) {
    return { currency: notePool.currency, amount: notePool.amount }
  }
  return rootState.application.selectedStatistic
}

export const state = () => {
  return {
    gasPriceParams: { gasPrice: toWei(toBN(50), 'gwei') },
    withdrawalNetworkFee: toBN(0),
    withdrawalFeeViaRelayer: toBN(0),
    isCalculatingFee: false
  }
}

export const getters = {
  oracle: (state, getters, rootState, rootGetters) => {
    const netId = Number(rootGetters['metamask/netId'])
    const { url: rpcUrl } = rootState.settings[`netId${netId}`].rpc
    const { gasPrices } = rootGetters['metamask/networkConfig']

    const { selectedRelayer } = rootState.relayer
    return getOracleForVersion({
      netId,
      rpcUrl,
      gasPrices,
      relayerVersion: selectedRelayer && selectedRelayer.version
    })
  },
  getGasPriceParams: (state) => {
    return state.gasPriceParams
  },
  gasPrice: (state, getters) => {
    const { gasPrice, maxFeePerGas } = getters.getGasPriceParams
    return maxFeePerGas || gasPrice
  },
  gasPriceInGwei: (state, getters) => {
    return fromWei(getters.gasPrice, 'gwei')
  }
}

export const mutations = {
  SET_FEE_CALCULATING(state, isCalculating) {
    state.isCalculatingFee = isCalculating
  },
  SAVE_GAS_PARAMS(state, payload) {
    state.gasPriceParams = payload
  },
  SAVE_WITHDRAWAL_NETWORK_FEE(state, gasFee) {
    state.withdrawalNetworkFee = gasFee
  },
  SAVE_WITHDRAWAL_FEE_VIA_RELAYER(state, fee) {
    state.withdrawalFeeViaRelayer = fee
  }
}

export const actions = {
  async fetchGasPrice({ getters, dispatch, commit, rootGetters }) {
    const { pollInterval } = rootGetters['metamask/networkConfig']
    const oracle = getters.oracle

    try {
      const gasPriceParams = await oracle.getGasPriceParams()
      if (
        getters.oracle === oracle &&
        gasPriceParams &&
        (gasPriceParams.maxFeePerGas || gasPriceParams.gasPrice)
      ) {
        commit('SAVE_GAS_PARAMS', gasPriceParams)
      }
    } catch (e) {
      console.error('fetchGasPrice', e)
    } finally {
      setTimeout(() => dispatch('fetchGasPrice'), 2000 * pollInterval)
    }
  },
  setDefaultGasPrice({ commit, rootGetters }) {
    const { gasPrices } = rootGetters['metamask/networkConfig']
    commit('SAVE_GAS_PARAMS', { gasPrice: toWei(gasPrices?.fast?.toFixed(9) || 0, 'gwei') })
  },
  async calculateWithdrawalNetworkFee({ getters, commit }, { tx }) {
    const withdrawalGas = await getters.oracle.getGas(tx, 'user_withdrawal')

    commit('SAVE_WITHDRAWAL_NETWORK_FEE', toBN(withdrawalGas))
  },
  async calculateWithdrawalFeeViaRelayer(
    { getters, commit, rootGetters, rootState },
    { tx, keepEthToReceive = false, currency: customCurrency, amount: customAmount } = {}
  ) {
    const reqId = ++feeCalcRequestId
    const isCurrent = () => reqId === feeCalcRequestId

    commit('SET_FEE_CALCULATING', true)
    try {
      const oracle = getters.oracle
      const feePercent = rootState.relayer.selectedRelayer.tornadoServiceFee
      const netId = rootGetters['metamask/netId']
      const nativeCurrency = rootGetters['metamask/nativeCurrency']
      const { currency, amount } = resolveQuoteInstance({
        rootState,
        netId,
        currency: customCurrency,
        amount: customAmount
      })
      const tokenConfig = rootGetters['metamask/networkConfig'].tokens[currency]
      if (!tokenConfig || tokenConfig.decimals === undefined) return null

      const { decimals } = tokenConfig
      const [gasPriceParams, withdrawalGas] = await Promise.all([
        typeof oracle.getGasPriceParams === 'function'
          ? oracle.getGasPriceParams().catch(() => null)
          : Promise.resolve(null),
        oracle.getGas(tx, 'user_withdrawal')
      ])
      if (!isCurrent()) return null

      if (gasPriceParams && (gasPriceParams.maxFeePerGas || gasPriceParams.gasPrice)) {
        commit('SAVE_GAS_PARAMS', gasPriceParams)
      }
      commit('SAVE_WITHDRAWAL_NETWORK_FEE', toBN(withdrawalGas))

      let ethToReceive = currency === nativeCurrency ? '0' : rootState.application.ethToReceive || '0'
      if (currency !== nativeCurrency && !keepEthToReceive) {
        ethToReceive = await oracle.calculateRefundInETH(currency.toLowerCase())
        if (!isCurrent()) return null

        commit('application/SAVE_ETH_TO_RECEIVE', { ethToReceive }, { root: true })
        commit('application/SAVE_DEFAULT_ETH_TO_RECEIVE', { ethToReceive }, { root: true })
      }

      const withdrawalFee = await oracle.calculateWithdrawalFeeViaRelayer(
        'user_withdrawal',
        tx,
        feePercent,
        currency.toLowerCase(),
        amount,
        decimals,
        ethToReceive,
        rootState.price.prices[currency.toLowerCase()]
      )
      if (!isCurrent()) return null

      const feeBN = toBN(withdrawalFee)
      const refundBN = currency === nativeCurrency ? toBN(0) : toBN(ethToReceive || 0)
      commit('SAVE_WITHDRAWAL_FEE_VIA_RELAYER', feeBN)
      return { fee: feeBN, refund: refundBN }
    } finally {
      if (isCurrent()) commit('SET_FEE_CALCULATING', false)
    }
  }
}

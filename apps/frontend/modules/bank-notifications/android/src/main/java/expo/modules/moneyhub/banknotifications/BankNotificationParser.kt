package expo.modules.moneyhub.banknotifications

import org.json.JSONObject
import java.math.BigInteger
import java.text.SimpleDateFormat
import java.util.Locale

internal object BankNotificationParser {
  private val money = Regex("""R\$\s*(\d{1,3}(?:\.\d{3})+,\d{2}|\d{1,10},\d{2})(?!\d|[.,]\d)""", RegexOption.IGNORE_CASE)
  private val ignore = phrase("""saldo dispon[ií]vel|saldo (?:da conta|atual)|promo[cç][aã]o|cashback dispon[ií]vel|limite dispon[ií]vel|(?:c[oó]digo|token) (?:de|para)|senha|agendad[oa]|agendamento|recusad[oa]|negad[oa]|estorn[oa]|cancelad[oa]|em processamento|pendente|n[aã]o (?:foi )?(?:aprovad[oa]|conclu[ií]d[oa]|realizad[oa]|efetuad[oa])""")
  private val financial = phrase("""pix|ted|transfer[eê]ncia|compra|cart[aã]o|saque|dep[oó]sito|pagamento|boleto|fatura|d[eé]bito|cr[eé]dito""")
  private val incoming = phrase("""recebeu|recebi(?:do|da)|creditad[oa]|entrou|dep[oó]sito (?:recebido|efetuado)|cr[eé]dito (?:em|na) (?:sua )?conta""")
  private val outgoing = phrase("""enviou|envia(?:do|da)|debitad[oa]|saiu|pagou|pag[oa]|saque (?:realizado|efetuado)|(?:pix|transfer[eê]ncia) (?:realizad[oa]|efetuad[oa])""")
  private val completed = phrase("""aprovad[oa]|conclu[ií]d[oa]|confirmad[oa]|realizad[oa]|efetuad[oa]""")
  private val card = phrase("""cart[aã]o|no cr[eé]dito|parcelad[oa]""")
  private val debit = phrase("""d[eé]bito|cart[aã]o de d[eé]bito""")
  private val ownTransfer = phrase("""mesma titularidade|(?:suas|minhas|pr[oó]prias) contas|entre contas pr[oó]prias""")
  private val cardDigits = Regex("""\b(?:cart[aã]o(?:\s+de\s+cr[eé]dito)?\s*(?:final|\*+)|final do cart[aã]o)\s*[:\-]?\s*(\d{4})\b""", RegexOption.IGNORE_CASE)
  private val otherAccountDigits = Regex("""\bconta(?:\s+(?:de\s+)?(?:origem|destino))?\s+(?:final|\*+)\s*[:\-]?\s*(\d{4})\b""", RegexOption.IGNORE_CASE)
  private val date = Regex("""\b(?:\d{4}-\d{2}-\d{2}|\d{2}/\d{2}/\d{4})\b""")
  private val dueDate = Regex("""\b(?:vencimento(?:\s+em)?|vence\s+em)\s*:?\s*(${date.pattern})""", RegexOption.IGNORE_CASE)
  private val installments = Regex("""\b(\d{1,3})\s*(?:x\b|parcelas\b|vezes\b)""", RegexOption.IGNORE_CASE)
  private val perInstallment = Regex("""\b\d{1,3}\s*(?:x|vezes|parcelas?)\s+de\s+R\$|\b(?:valor (?:da|por) parcela|parcelas? de)\b""", RegexOption.IGNORE_CASE)
  private val bankReference = Regex("""\b(?:end[- ]?to[- ]?end|e2e|id\s+(?:da\s+)?transa[cç][aã]o)\s*[:#-]?\s*([a-z0-9-]{16,80})\b""", RegexOption.IGNORE_CASE)
  private val entity = Regex("""^\s*(?:em|no|na|para|de)\s+([^\n;]{2,90})""", RegexOption.IGNORE_CASE)

  private fun phrase(pattern: String) = Regex("\\b(?:$pattern)\\b", RegexOption.IGNORE_CASE)

  fun capture(text: String, captureDate: String, allowAnalysis: Boolean): JSONObject? {
    if (ignore.containsMatchIn(text) || !financial.containsMatchIn(text)) return null
    val amounts = money.findAll(text).toList()
    if (amounts.isEmpty()) return null
    val values = amounts.map { it.groupValues[1].replace(".", "").replace(",", "").toBigInteger() }.distinct()
    val value = values.singleOrNull()?.takeIf { it > BigInteger.ZERO && it.toString().length <= 12 }
    val result = JSONObject()
    val kind = classify(text)
    val count = installments.find(text)?.groupValues?.get(1)?.toIntOrNull()
    val installmentAmount = perInstallment.containsMatchIn(text)
      && !phrase("""valor total|total da compra""").containsMatchIn(text)
    val cardInstallmentsUnknown = kind == "CARD_PURCHASE" && phrase("""parcelad[oa]""").containsMatchIn(text) && count == null
    val due = dueDate.find(text)?.groups?.get(1)
    val statementDate = due?.value?.let(::isoCalendarDate)
    if (statementDate != null) result.put("statementDate", statementDate)
    if (value != null && kind != null && !installmentAmount && !cardInstallmentsUnknown && (count == null || count in 1..120)) {
      val dates = date.findAll(text).filter { it.range != due?.range }.mapNotNull { isoCalendarDate(it.value) }.distinct().toList()
      val movementDate = dates.singleOrNull() ?: captureDate
      val party = entity.find(text.substring(amounts.first().range.last + 1))?.groupValues?.get(1)
        ?.substringBefore(RegexHolder.details)?.trim(' ', '.', ',', '!', ':')
        ?.let(::redact)?.takeIf { it.isNotBlank() && !it.contains("[oculto]") && it.any(Char::isLetter) }
      result.put("movement", JSONObject().apply {
        put("kind", kind)
        put("amountCents", value.toString())
        put("date", movementDate)
        put("description", party?.take(120) ?: defaultDescription(kind, text))
        if (kind == "CARD_PURCHASE") put("installments", count ?: 1)
      })
    } else if (allowAnalysis && !installmentAmount) {
      result.put("messageForAnalysis", redact(text).take(700))
    } else return null
    cardDigits.find(text)?.let { result.put("cardDigits", it.groupValues[1]) }
    otherAccountDigits.find(text)?.let { result.put("otherAccountDigits", it.groupValues[1]) }
    bankReference.find(text)?.let { result.put("bankReference", it.groupValues[1].uppercase()) }
    return result
  }

  private fun isoCalendarDate(value: String): String? {
    val pattern = if ('/' in value) "dd/MM/yyyy" else "yyyy-MM-dd"
    val format = SimpleDateFormat(pattern, Locale.ROOT).apply { isLenient = false }
    return runCatching { format.parse(value)?.let { isoDate().format(it) } }.getOrNull()
  }

  private fun classify(text: String): String? {
    val creditIn = incoming.containsMatchIn(text)
    val cashOut = outgoing.containsMatchIn(text)
    if (creditIn && cashOut) return null
    if (ownTransfer.containsMatchIn(text)) return when {
      creditIn -> "TRANSFER_IN"
      cashOut -> "TRANSFER_OUT"
      else -> null
    }
    if (phrase("fatura").containsMatchIn(text) && phrase("pagamento|pag[oa]|pagou").containsMatchIn(text)) {
      return if (cashOut || creditIn || completed.containsMatchIn(text)) "CARD_PAYMENT" else null
    }
    if (phrase("compra").containsMatchIn(text) && completed.containsMatchIn(text)) {
      return when {
        debit.containsMatchIn(text) -> "EXPENSE"
        card.containsMatchIn(text) -> "CARD_PURCHASE"
        else -> null
      }
    }
    if (creditIn) return "INCOME"
    if (cashOut || phrase("pagamento|boleto").containsMatchIn(text) && completed.containsMatchIn(text)) return "EXPENSE"
    return null
  }

  private fun defaultDescription(kind: String, text: String) = when (kind) {
    "INCOME" -> if (phrase("pix").containsMatchIn(text)) "Pix recebido" else "Entrada bancária"
    "EXPENSE" -> when {
      phrase("pix").containsMatchIn(text) -> "Pix enviado"
      phrase("boleto").containsMatchIn(text) -> "Boleto pago"
      else -> "Saída bancária"
    }
    "CARD_PURCHASE" -> "Compra no cartão"
    "CARD_PAYMENT" -> "Pagamento de fatura"
    else -> "Transferência entre contas"
  }

  private fun redact(text: String): String {
    val withoutLinks = Regex("""https?://\S+|[\w.+-]+@[\w.-]+\.[a-z]{2,}""", RegexOption.IGNORE_CASE).replace(text, "[oculto]")
    val withoutReferences = bankReference.replace(withoutLinks, "[oculto]")
    val withoutCardDigits = cardDigits.replace(withoutReferences) { match ->
      match.value.dropLast(match.groupValues[1].length) + "[oculto]"
    }
    val withoutDocuments = Regex("""\b\d{3}\.\d{3}\.\d{3}-\d{2}\b|\b\d{2}\.\d{3}\.\d{3}/\d{4}-\d{2}\b|\b[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\b""", RegexOption.IGNORE_CASE)
      .replace(withoutCardDigits, "[oculto]")
    return Regex(
      money.pattern + """|\b[a-z]*\d{7,}[a-z\d]*\b|\b(?:final|conta|ag[êe]ncia|chave)\s*[:*\-]?\s*\d{3,}(?:[-. ]\d+)?|\+?\d{2}\s*\(?\d{2}\)?\s*\d{4,5}[- ]?\d{4}""",
      RegexOption.IGNORE_CASE
    ).replace(withoutDocuments) { if (money.matches(it.value)) it.value else "[oculto]" }
  }

  private object RegexHolder {
    val details = Regex("""\s+(?:às|na data|em \d{2}/|pelo cart[aã]o|no cart[aã]o|em \d{1,3}\s*x|com o cart[aã]o|final|cpf|cnpj)\b""", RegexOption.IGNORE_CASE)
  }

  private fun String.substringBefore(separator: Regex): String {
    val match = separator.find(this) ?: return this
    return substring(0, match.range.first)
  }
}

internal fun isoDate() = SimpleDateFormat("yyyy-MM-dd", Locale.ROOT)

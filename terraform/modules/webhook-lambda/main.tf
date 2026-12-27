###############################################################################
# Module: webhook-lambda
#
# Meta Webhook receiver Lambda + GET/POST /api/webhook routes on the shared
# API Gateway created by the app-lambda module.
# No Lambda Web Adapter — receives API Gateway HTTP API proxy events directly.
# Build: `cd webhook && npm run build` produces dist/handler.js (CJS bundle).
###############################################################################

terraform {
  required_version = ">= 1.6"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
  }
}

data "aws_region" "current" {}
data "aws_caller_identity" "current" {}

locals {
  ssm_path_clean = trim(var.ssm_path_prefix, "/")
  ssm_arn_prefix = "arn:aws:ssm:${data.aws_region.current.name}:${data.aws_caller_identity.current.account_id}:parameter/${local.ssm_path_clean}"
}

###############################################################################
# IAM role
###############################################################################

data "aws_iam_policy_document" "lambda_assume_role" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "webhook_lambda" {
  name               = "${var.name_prefix}-webhook-lambda-role"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume_role.json
  tags               = var.tags
}

data "aws_iam_policy_document" "webhook_lambda_policy" {
  statement {
    sid       = "SSMRead"
    actions   = ["ssm:GetParameter"]
    resources = ["${local.ssm_arn_prefix}/*"]
  }

  statement {
    sid       = "SSMReadMasterKey"
    actions   = ["ssm:GetParameter"]
    resources = [var.master_key_ssm_arn]
  }

  statement {
    sid       = "SQSSendMessage"
    actions   = ["sqs:SendMessage"]
    resources = compact([var.sqs_queue_arn, var.summary_queue_arn])
  }

  # 009: 受信添付メディアの保存先バケットへの書き込み (Put のみ、List は付与しない)
  dynamic "statement" {
    for_each = var.media_bucket_arn != "" ? [1] : []
    content {
      sid       = "S3PutMediaObject"
      actions   = ["s3:PutObject"]
      resources = ["${var.media_bucket_arn}/*"]
    }
  }

  # #114: ingest キュー (受信側が送り、同じ Lambda が受け取る)
  statement {
    sid = "SQSIngest"
    actions = [
      "sqs:SendMessage",
      "sqs:ReceiveMessage",
      "sqs:DeleteMessage",
      "sqs:GetQueueAttributes",
    ]
    resources = [aws_sqs_queue.ingest.arn]
  }

  statement {
    sid = "CloudWatchLogs"
    actions = [
      "logs:CreateLogStream",
      "logs:PutLogEvents",
    ]
    resources = [
      "${aws_cloudwatch_log_group.webhook_lambda.arn}:*",
    ]
  }
}

resource "aws_iam_role_policy" "webhook_lambda" {
  name   = "${var.name_prefix}-webhook-lambda-policy"
  role   = aws_iam_role.webhook_lambda.id
  policy = data.aws_iam_policy_document.webhook_lambda_policy.json
}

###############################################################################
# CloudWatch Log Group
###############################################################################

resource "aws_cloudwatch_log_group" "webhook_lambda" {
  name              = "/aws/lambda/${var.name_prefix}-webhook"
  retention_in_days = 30
  tags              = var.tags
}

###############################################################################
# Ingest queue (#114)
#
# 受信ボディ (顧客の本文を含む) を一時的に置くので SSE を有効にする。
# 可視性タイムアウトは Lambda timeout の 6 倍。
###############################################################################

resource "aws_sqs_queue" "ingest_dlq" {
  name                      = "${var.name_prefix}-webhook-ingest-dlq"
  message_retention_seconds = 1209600 # 14 days
  sqs_managed_sse_enabled   = true
  tags                      = var.tags
}

resource "aws_sqs_queue" "ingest" {
  name                       = "${var.name_prefix}-webhook-ingest-queue"
  visibility_timeout_seconds = 360
  message_retention_seconds  = 345600 # 4 days
  sqs_managed_sse_enabled    = true

  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.ingest_dlq.arn
    maxReceiveCount     = 5
  })

  tags = var.tags
}

resource "aws_lambda_event_source_mapping" "ingest" {
  event_source_arn = aws_sqs_queue.ingest.arn
  function_name    = aws_lambda_function.webhook.arn
  batch_size       = 1

  scaling_config {
    maximum_concurrency = 5 # DB 接続数を抑える
  }

  depends_on = [aws_iam_role_policy.webhook_lambda]
}

resource "aws_cloudwatch_metric_alarm" "ingest_dlq" {
  alarm_name          = "${var.name_prefix}-webhook-ingest-dlq"
  alarm_description   = "Webhook events could not be processed and reached the DLQ"
  namespace           = "AWS/SQS"
  metric_name         = "ApproximateNumberOfMessagesVisible"
  dimensions          = { QueueName = aws_sqs_queue.ingest_dlq.name }
  statistic           = "Maximum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [var.alarm_sns_topic_arn]
  tags                = var.tags
}

###############################################################################
# Lambda Function
###############################################################################

resource "aws_lambda_function" "webhook" {
  function_name = "${var.name_prefix}-webhook"
  role          = aws_iam_role.webhook_lambda.arn
  runtime       = "nodejs22.x"
  handler       = "handler.handler"
  # 009: 添付メディア (最大 25MB) をダウンロードするため 1024MB (research.md R6)。
  # #114: ダウンロードは ingest キューの処理側で行うので timeout は 60s。
  memory_size = 1024
  timeout     = 60

  s3_bucket = var.lambda_package_s3_bucket
  s3_key    = var.lambda_package_s3_key

  environment {
    variables = {
      SSM_PATH_PREFIX                 = var.ssm_path_prefix
      SQS_QUEUE_URL                   = var.sqs_queue_url
      INGEST_QUEUE_URL                = aws_sqs_queue.ingest.url
      AI_SUMMARY_QUEUE_URL            = var.summary_queue_url
      SUMMARY_TRIGGER_THRESHOLD_CHARS = var.summary_trigger_threshold_chars
      SUMMARY_PIPELINE_ENABLED        = var.summary_pipeline_enabled
      MEDIA_BUCKET_NAME               = var.media_bucket_name
    }
  }

  depends_on = [aws_cloudwatch_log_group.webhook_lambda]

  tags = var.tags
}

###############################################################################
# API Gateway routes (injected into the shared HTTP API)
# Only /api/webhook is handled here; all other /api/* routes go to app-lambda.
###############################################################################

resource "aws_apigatewayv2_integration" "webhook_lambda" {
  api_id                 = var.api_gateway_id
  integration_type       = "AWS_PROXY"
  integration_uri        = aws_lambda_function.webhook.invoke_arn
  payload_format_version = "2.0"
}

resource "aws_apigatewayv2_route" "webhook_get" {
  api_id    = var.api_gateway_id
  route_key = "GET /api/webhook"
  target    = "integrations/${aws_apigatewayv2_integration.webhook_lambda.id}"
}

resource "aws_apigatewayv2_route" "webhook_post" {
  api_id    = var.api_gateway_id
  route_key = "POST /api/webhook"
  target    = "integrations/${aws_apigatewayv2_integration.webhook_lambda.id}"
}

resource "aws_lambda_permission" "apigw_invoke" {
  statement_id  = "AllowAPIGatewayInvoke"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.webhook.function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${var.api_gateway_execution_arn}/*/*/api/webhook"
}

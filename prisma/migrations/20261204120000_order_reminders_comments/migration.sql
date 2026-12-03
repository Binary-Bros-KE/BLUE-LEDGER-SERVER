-- Customer Order Requests: the completion reminder (a delivered order not completed after 18 hours,
-- then every 24 hours) and comments with @mentions (services/order-request-comment-service.ts).
ALTER TABLE "order_requests" ADD COLUMN "completionRemindedAt" TIMESTAMP(3);
-- Everyone ever tagged in the order's comments: they may open it (read + comment) even if they
-- couldn't otherwise. A column default, so existing rows need no UPDATE (RLS hides them from one).
ALTER TABLE "order_requests" ADD COLUMN "mentionedIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

CREATE TABLE "order_request_comments" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "orderRequestId" TEXT NOT NULL,
    "authorId" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "mentionedIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "order_request_comments_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "order_request_comments_tenantId_orderRequestId_idx" ON "order_request_comments"("tenantId", "orderRequestId");

ALTER TABLE "order_request_comments" ADD CONSTRAINT "order_request_comments_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Same tenant isolation as every other tenant table.
ALTER TABLE "order_request_comments" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "order_request_comments" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "order_request_comments"
  USING ("tenantId" = current_setting('app.tenant_id', true));

-- CreateTable
CREATE TABLE "ClientLineSales" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "serviceLineId" TEXT NOT NULL,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ClientLineSales_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ClientLineSales_userId_serviceLineId_idx" ON "ClientLineSales"("userId", "serviceLineId");

-- CreateIndex
CREATE INDEX "ClientLineSales_serviceLineId_idx" ON "ClientLineSales"("serviceLineId");

-- CreateIndex
CREATE UNIQUE INDEX "ClientLineSales_clientId_serviceLineId_userId_key" ON "ClientLineSales"("clientId", "serviceLineId", "userId");

-- AddForeignKey
ALTER TABLE "ClientLineSales" ADD CONSTRAINT "ClientLineSales_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ClientLineSales" ADD CONSTRAINT "ClientLineSales_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ClientLineSales" ADD CONSTRAINT "ClientLineSales_serviceLineId_fkey" FOREIGN KEY ("serviceLineId") REFERENCES "ServiceLine"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


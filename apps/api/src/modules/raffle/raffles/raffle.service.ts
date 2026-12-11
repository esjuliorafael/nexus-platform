import {
  Prisma,
  PrismaClient,
  RaffleStatus,
  RaffleDistribution,
} from "@prisma/client-raffle";
import { ticketService } from "../tickets/ticket.service";
import { mediaAssetService } from "../../store/media-assets/media-asset.service";
import bcrypt from "bcrypt";
import { toPublicRaffle } from "./raffle-access";
import { encryptRaffleAccessCode } from "./raffle-access-code-crypto";
import {
  ensureRaffleWhatsappHeader,
  releaseRaffleWhatsappHeader,
} from "./raffle-whatsapp-media.service";

const toAdminRaffle = <
  T extends {
    earlyAccessCodeHash?: string | null;
    earlyAccessCodeEncrypted?: string | null;
  },
>(raffle: T) => ({
  ...toPublicRaffle(raffle),
  earlyAccessCodeAvailable: Boolean(raffle.earlyAccessCodeEncrypted),
});

async function allocateRaffleEditionNumber(tx: Prisma.TransactionClient) {
  const sequence = await tx.raffleEditionSequence.upsert({
    where: { id: 1 },
    create: { id: 1, lastAssigned: 1 },
    update: { lastAssigned: { increment: 1 } },
  });
  return sequence.lastAssigned;
}

export const raffleService = {
  async getAllActive(prisma: PrismaClient, options?: { catalogOnly?: boolean }) {
    const now = new Date();
    const catalogAvailabilityWhere = options?.catalogOnly
      ? {
          AND: [
            {
              OR: [
                { participationStartsAt: null },
                { participationStartsAt: { lte: now } },
              ],
            },
            {
              OR: [
                { participationEndsAt: null },
                { participationEndsAt: { gt: now } },
              ],
            },
          ],
        }
      : {};
    const raffles = await prisma.raffle.findMany({
      where: {
        status: RaffleStatus.ACTIVE,
        published: true,
        ...catalogAvailabilityWhere,
      },
      include: { gallery: true, prizes: { orderBy: { position: "asc" } } },
      orderBy: [
        { featured: "desc" },
        { featuredOrder: "asc" },
        { createdAt: "desc" },
      ],
    });
    const raffleIds = raffles.map((raffle) => raffle.id);
    if (!raffleIds.length) return [];

    const recentThreshold = new Date(Date.now() - 60 * 60 * 1000);
    const [activeSales, activeHolds] = await Promise.all([
      prisma.ticketSale.findMany({
        where: {
          raffleId: { in: raffleIds },
          paymentStatus: { in: ["PENDING", "PAID"] },
        },
        select: {
          raffleId: true,
          ticketNumber: true,
          paymentStatus: true,
          createdAt: true,
        },
      }),
      prisma.rafflePaymentHoldTicket.findMany({
        where: {
          raffleId: { in: raffleIds },
          hold: {
            status: { in: ["ACTIVE", "PROCESSING"] },
            expiresAt: { gt: new Date() },
          },
        },
        select: { raffleId: true, ticketNumber: true },
      }),
    ]);

    const metrics = new Map<
      number,
      {
        reservedNumbers: Set<string>;
        paidNumbers: Set<string>;
        recentActivityNumbers: Set<string>;
        lastParticipationAt: Date | null;
      }
    >();
    raffleIds.forEach((id) =>
      metrics.set(id, {
        reservedNumbers: new Set(),
        paidNumbers: new Set(),
        recentActivityNumbers: new Set(),
        lastParticipationAt: null,
      }),
    );

    activeSales.forEach((sale) => {
      const current = metrics.get(sale.raffleId);
      if (!current) return;
      if (sale.paymentStatus === "PAID") {
        current.paidNumbers.add(sale.ticketNumber);
        current.reservedNumbers.delete(sale.ticketNumber);
      } else if (!current.paidNumbers.has(sale.ticketNumber)) {
        current.reservedNumbers.add(sale.ticketNumber);
      }
      if (
        sale.createdAt &&
        (!current.lastParticipationAt ||
          sale.createdAt > current.lastParticipationAt)
      ) {
        current.lastParticipationAt = sale.createdAt;
      }
      if (sale.createdAt >= recentThreshold) {
        current.recentActivityNumbers.add(sale.ticketNumber);
      }
    });
    activeHolds.forEach((hold) => {
      const current = metrics.get(hold.raffleId);
      if (current && !current.paidNumbers.has(hold.ticketNumber)) {
        current.reservedNumbers.add(hold.ticketNumber);
      }
    });

    return raffles.map((raffle) => {
      const raffleMetrics = metrics.get(raffle.id)!;
      const reserved = raffleMetrics.reservedNumbers.size;
      const paid = raffleMetrics.paidNumbers.size;
      const occupied = reserved + paid;
      return {
        ...toPublicRaffle(raffle),
        ticketStats: {
          total: raffle.ticketQuantity,
          available: Math.max(0, raffle.ticketQuantity - occupied),
          reserved,
          paid,
          occupancyPercent: raffle.ticketQuantity
            ? Math.min(
                100,
                Math.round((occupied / raffle.ticketQuantity) * 100),
              )
            : 0,
          recentActivityCount: raffleMetrics.recentActivityNumbers.size,
          lastParticipationAt:
            raffleMetrics.lastParticipationAt?.toISOString() ?? null,
        },
      };
    });
  },

  async getRecentResults(prisma: PrismaClient) {
    const raffles = await prisma.raffle.findMany({
      where: {
        status: RaffleStatus.FINISHED,
        published: true,
        winningNumber: { not: null },
        resultPublishedAt: { not: null },
      },
      select: {
        id: true,
        title: true,
        image: true,
        imagePoster: true,
        drawDate: true,
        resultReferenceNumber: true,
        winningNumber: true,
        winningTicketNumber: true,
        resultResolutionStatus: true,
        resultPublishedAt: true,
        opportunities: true,
        digits: true,
        prizes: {
          where: { resultPublishedAt: { not: null } },
          orderBy: { position: "asc" },
          select: {
            id: true,
            position: true,
            title: true,
            winningNumber: true,
            winningTicketNumber: true,
            resultResolutionStatus: true,
          },
        },
      },
      orderBy: { resultPublishedAt: "desc" },
      take: 3,
    });

    return raffles;
  },

  async getPublicById(prisma: PrismaClient, id: number) {
    const raffle = await prisma.raffle.findFirst({
      where: {
        id,
        published: true,
        OR: [
          { status: RaffleStatus.ACTIVE },
          { status: RaffleStatus.FINISHED, winningNumber: { not: null } },
        ],
      },
      include: {
        gallery: true,
        extraOpportunities: true,
        prizes: { orderBy: { position: "asc" } },
      },
    });
    return raffle ? toPublicRaffle(raffle) : null;
  },

  async getById(prisma: PrismaClient, id: number) {
    return prisma.raffle.findUnique({
      where: { id },
      include: {
        gallery: true,
        extraOpportunities: true,
        prizes: { orderBy: { position: "asc" } },
      },
    });
  },

  async getAllAdmin(prisma: PrismaClient) {
    const raffles = await prisma.raffle.findMany({
      include: { gallery: true, prizes: { orderBy: { position: "asc" } } },
      orderBy: { createdAt: "desc" },
    });
    return raffles.map(toAdminRaffle);
  },

  async create(prisma: PrismaClient, data: any) {
    const {
      gallery,
      earlyAccessCode,
      clearEarlyAccessCode: _clearEarlyAccessCode,
      coverPosterAssetId,
      prizes,
      ...raffleData
    } = data;
    const earlyAccessCodeHash = earlyAccessCode
      ? await bcrypt.hash(earlyAccessCode, 12)
      : null;
    const sharedParticipationActivatedAt = raffleData.sharedParticipationEnabled
      ? new Date()
      : null;
    if (coverPosterAssetId && raffleData.image) {
      raffleData.imagePoster = await mediaAssetService.adoptPosterByUrl(
        raffleData.image,
        coverPosterAssetId,
      );
    }
    if (raffleData.winningNumber) raffleData.resultPublishedAt = new Date();
    const created = await prisma.$transaction(async (tx) => {
      const editionNumber =
        raffleData.published === false
          ? null
          : await allocateRaffleEditionNumber(tx);
      const raffle = await tx.raffle.create({
        data: {
          ...raffleData,
          editionNumber,
          earlyAccessCodeHash,
          earlyAccessCodeEncrypted: null,
          sharedParticipationActivatedAt,
          ticketPrice: raffleData.ticketPrice.toString(), // Prisma Decimal
          gallery: gallery?.length ? { create: gallery } : undefined,
          prizes: {
            create: prizes.map(
              (
                prize: {
                  title: string;
                  description: string;
                  winnerRule?: string | null;
                  resultSource: string;
                  resultSourceLabel?: string | null;
                },
                index: number,
              ) => ({
                title: prize.title,
                description: prize.description,
                winnerRule: prize.winnerRule || null,
                resultSource: prize.resultSource,
                resultSourceLabel:
                  prize.resultSource === "CUSTOM"
                    ? prize.resultSourceLabel || null
                    : null,
                position: index + 1,
              }),
            ),
          },
        },
      });

      const { digits, startFromZero } =
        await ticketService.generateOpportunities(tx, raffle);

      return tx.raffle.update({
        where: { id: raffle.id },
        data: {
          digits,
          useZero: startFromZero,
          earlyAccessCodeEncrypted: earlyAccessCode
            ? encryptRaffleAccessCode(earlyAccessCode, raffle.id)
            : null,
        },
        include: {
          gallery: true,
          prizes: { orderBy: { position: "asc" } },
        },
      });
    });

    let whatsappHeaderUrl: string | null = null;
    try {
      const sourceUrl =
        created.imageType === "VIDEO"
          ? created.imagePoster || created.image
          : created.image;
      whatsappHeaderUrl = await ensureRaffleWhatsappHeader(created.id, sourceUrl);
    } catch (error) {
      console.warn(`No se pudo preparar el header de WhatsApp para la rifa ${created.id}:`, error);
    }
    const persisted = await prisma.raffle.update({
      where: { id: created.id },
      data: { whatsappHeaderUrl },
      include: { gallery: true, prizes: { orderBy: { position: "asc" } } },
    });
    return toAdminRaffle(persisted);
  },

  async updateFeatured(
    prisma: PrismaClient,
    id: number,
    featured: boolean,
    featuredOrder?: number | null,
  ) {
    return prisma.$transaction(async (tx) => {
      const current = await tx.raffle.findUnique({ where: { id } });
      if (!current) return null;

      if (featured) {
        if (current.status !== RaffleStatus.ACTIVE || !current.published) {
          throw new Error("RAFFLE_NOT_ELIGIBLE_FOR_FEATURED");
        }

        const featuredCount = await tx.raffle.count({
          where: {
            featured: true,
            id: { not: id },
          },
        });
        if (!current.featured && featuredCount >= 3) {
          throw new Error("FEATURED_RAFFLE_LIMIT");
        }

        const highestOrder = await tx.raffle.aggregate({
          where: { featured: true, id: { not: id } },
          _max: { featuredOrder: true },
        });
        const resolvedOrder =
          featuredOrder ??
          current.featuredOrder ??
          (highestOrder._max.featuredOrder ?? 0) + 1;

        const updated = await tx.raffle.update({
          where: { id },
          data: { featured: true, featuredOrder: resolvedOrder },
        });
        return toAdminRaffle(updated);
      }

      const updated = await tx.raffle.update({
        where: { id },
        data: { featured: false, featuredOrder: null },
      });
      return toAdminRaffle(updated);
    });
  },

  async reorderFeatured(prisma: PrismaClient, ids: number[]) {
    return prisma.$transaction(async (tx) => {
      const eligible = await tx.raffle.findMany({
        where: {
          id: { in: ids },
          featured: true,
          published: true,
          status: RaffleStatus.ACTIVE,
        },
        select: { id: true },
      });
      if (eligible.length !== ids.length) {
        throw new Error("INVALID_FEATURED_RAFFLE_ORDER");
      }

      await Promise.all(
        ids.map((id, index) =>
          tx.raffle.update({
            where: { id },
            data: { featuredOrder: index + 1 },
          }),
        ),
      );

      const raffles = await tx.raffle.findMany({
        where: { id: { in: ids } },
        include: { gallery: true, prizes: { orderBy: { position: "asc" } } },
        orderBy: { featuredOrder: "asc" },
      });
      return raffles.map(toAdminRaffle);
    });
  },

  async update(prisma: PrismaClient, id: number, data: any) {
    const {
      gallery,
      prizes,
      earlyAccessCode,
      clearEarlyAccessCode,
      coverPosterAssetId,
      ...updateData
    } = data;
    // Read the current record once for result publication, universe changes, and media cleanup.
    const current = await prisma.raffle.findUnique({
      where: { id },
      include: { gallery: true },
    });
    if (coverPosterAssetId) {
      const videoUrl = updateData.image ?? current?.image;
      if (!videoUrl) throw new Error("La portada de video no esta disponible.");
      updateData.imagePoster = await mediaAssetService.adoptPosterByUrl(
        videoUrl,
        coverPosterAssetId,
      );
    }
    if (earlyAccessCode) {
      updateData.earlyAccessCodeHash = await bcrypt.hash(earlyAccessCode, 12);
      updateData.earlyAccessCodeEncrypted = encryptRaffleAccessCode(
        earlyAccessCode,
        id,
      );
    }
    if (clearEarlyAccessCode || updateData.earlyAccessEnabled === false) {
      updateData.earlyAccessCodeHash = null;
      updateData.earlyAccessCodeEncrypted = null;
    }
    if (data.ticketPrice) updateData.ticketPrice = data.ticketPrice.toString();
    if (updateData.status && updateData.status !== RaffleStatus.ACTIVE) {
      updateData.featured = false;
      updateData.featuredOrder = null;
    }
    if (updateData.published === false) {
      updateData.featured = false;
      updateData.featuredOrder = null;
    }
    if (updateData.winningNumber !== undefined) {
      if (!updateData.winningNumber) {
        updateData.resultPublishedAt = null;
      } else if (
        updateData.winningNumber !== current?.winningNumber ||
        !current?.resultPublishedAt
      ) {
        updateData.resultPublishedAt = new Date();
      }
    }

    if (updateData.sharedParticipationEnabled !== undefined) {
      updateData.sharedParticipationActivatedAt = updateData.sharedParticipationEnabled
        ? (!current?.sharedParticipationEnabled ? new Date() : current.sharedParticipationActivatedAt)
        : null;
    }

    // Release replaced media only after the database update succeeds.
    const universeDefinitionChanged = Boolean(
      current &&
      ((updateData.ticketQuantity !== undefined &&
        updateData.ticketQuantity !== current.ticketQuantity) ||
        (updateData.opportunities !== undefined &&
          updateData.opportunities !== current.opportunities) ||
        (updateData.distribution !== undefined &&
          updateData.distribution !== current.distribution)),
    );

    const updated = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM raffles WHERE id = ${id} FOR UPDATE`;
      const currentEdition = await tx.raffle.findUnique({
        where: { id },
        select: { editionNumber: true },
      });
      const editionNumber =
        updateData.published === true && currentEdition?.editionNumber == null
          ? await allocateRaffleEditionNumber(tx)
          : undefined;
      const raffle = await tx.raffle.update({
        where: { id },
        data: {
          ...updateData,
          ...(editionNumber !== undefined ? { editionNumber } : {}),
          ...(gallery !== undefined
            ? {
                gallery: {
                  deleteMany: {},
                  ...(gallery.length ? { create: gallery } : {}),
                },
              }
            : {}),
          ...(prizes !== undefined
            ? {
                prizes: {
                  deleteMany: {},
                  create: prizes.map(
                    (
                      prize: {
                        title: string;
                        description: string;
                        winnerRule?: string | null;
                        resultSource: string;
                        resultSourceLabel?: string | null;
                      },
                      index: number,
                    ) => ({
                      title: prize.title,
                      description: prize.description,
                      winnerRule: prize.winnerRule || null,
                      resultSource: prize.resultSource,
                      resultSourceLabel:
                        prize.resultSource === "CUSTOM"
                          ? prize.resultSourceLabel || null
                          : null,
                      position: index + 1,
                    }),
                  ),
                },
              }
            : {}),
        },
        include: {
          gallery: true,
          prizes: { orderBy: { position: "asc" } },
        },
      });

      if (!universeDefinitionChanged) return raffle;

      await tx.raffleOpportunity.deleteMany({ where: { raffleId: id } });
      const { digits, startFromZero } =
        await ticketService.generateOpportunities(tx, raffle);
      return tx.raffle.update({
        where: { id },
        data: { digits, useZero: startFromZero },
        include: {
          gallery: true,
          prizes: { orderBy: { position: "asc" } },
        },
      });
    });

    const coverChanged =
      data.image !== undefined ||
      data.imageType !== undefined ||
      data.imagePoster !== undefined ||
      coverPosterAssetId !== undefined;
    if (coverChanged && current) {
      let whatsappHeaderUrl: string | null = null;
      try {
        const sourceUrl =
          updated.imageType === "VIDEO"
            ? updated.imagePoster || updated.image
            : updated.image;
        whatsappHeaderUrl = await ensureRaffleWhatsappHeader(id, sourceUrl);
      } catch (error) {
        console.warn(`No se pudo actualizar el header de WhatsApp para la rifa ${id}:`, error);
      }
      const withWhatsappHeader = await prisma.raffle.update({
        where: { id },
        data: { whatsappHeaderUrl },
        include: { gallery: true, prizes: { orderBy: { position: "asc" } } },
      });
      if (current.whatsappHeaderUrl && current.whatsappHeaderUrl !== whatsappHeaderUrl) {
        await releaseRaffleWhatsappHeader(current.whatsappHeaderUrl);
      }
      return toAdminRaffle(withWhatsappHeader);
    }
    if (
      data.image !== undefined &&
      current?.image &&
      current.image !== data.image
    ) {
      await mediaAssetService.releaseByUrlIfUnreferenced(current.image);
    }

    if (gallery !== undefined && current) {
      const retainedUrls = new Set(
        gallery.map((item: { filePath: string }) => item.filePath),
      );
      for (const item of current.gallery) {
        if (!retainedUrls.has(item.filePath)) {
          await mediaAssetService.releaseByUrlIfUnreferenced(item.filePath);
        }
      }
    }

    return toAdminRaffle(updated);
  },

  async delete(prisma: PrismaClient, id: number) {
    // 1. Buscar para obtener la imagen de portada y galería
    const raffle = await prisma.raffle.findUnique({
      where: { id },
      include: { gallery: true },
    });

    if (raffle) {
      // 2. Borrar portada de R2
      if (raffle.image) {
        await mediaAssetService.releaseByUrlIfUnreferenced(raffle.image);
      }
      await releaseRaffleWhatsappHeader(raffle.whatsappHeaderUrl);
      // 3. Borrar galería de R2
      for (const item of raffle.gallery) {
        await mediaAssetService.releaseByUrlIfUnreferenced(item.filePath);
      }
    }

    // 4. Borrado físico de la base de datos (Cascade borrará RaffleGallery en DB)
    return prisma.raffle.delete({
      where: { id },
    });
  },
};

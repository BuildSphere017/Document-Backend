import { prisma } from "../config/prisma.js"
import { ApiError } from "../utils/ApiError.js"
import type {
  CreateDepartmentInput,
  UpdateDepartmentInput,
} from "../validation/department.validation.js"

export const departmentService = {
  async list() {
    return prisma.department.findMany({
      orderBy: { name: "asc" },
      include: { _count: { select: { users: true } } },
    })
  },

  async create(input: CreateDepartmentInput) {
    const exists = await prisma.department.findUnique({ where: { name: input.name } })
    if (exists) throw ApiError.conflict("Department name already exists")
    // Whitelist the writable fields; never pass the raw body to Prisma.
    return prisma.department.create({
      data: {
        name: input.name,
        description: input.description,
        ...(input.color ? { color: input.color } : {}),
      },
      include: { _count: { select: { users: true } } },
    })
  },

  async update(id: string, input: UpdateDepartmentInput) {
    const dept = await prisma.department.findUnique({ where: { id } })
    if (!dept) throw ApiError.notFound("Department not found")
    if (input.name && input.name !== dept.name) {
      const taken = await prisma.department.findUnique({ where: { name: input.name } })
      if (taken) throw ApiError.conflict("Department name already exists")
    }
    return prisma.department.update({
      where: { id },
      data: {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.color !== undefined ? { color: input.color } : {}),
      },
      include: { _count: { select: { users: true } } },
    })
  },

  async remove(id: string) {
    const dept = await prisma.department.findUnique({ where: { id }, include: { _count: { select: { users: true } } } })
    if (!dept) throw ApiError.notFound("Department not found")
    if (dept._count.users > 0) throw ApiError.badRequest(`Cannot delete — ${dept._count.users} user(s) belong to this department`)
    await prisma.department.delete({ where: { id } })
    return { success: true }
  },
}

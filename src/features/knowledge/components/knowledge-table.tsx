import Link from "next/link";
import { FileText, ChevronRight } from "lucide-react";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { formatDateTime } from "@/lib/format";
import type { KnowledgeListResponse } from "../api/types";
import { KnowledgeStatusBadge } from "./knowledge-status-badge";

export function KnowledgeTable({ documents }: { documents: KnowledgeListResponse["items"] }) {
  return (
    <div className="border-border bg-card overflow-x-auto rounded-xl border">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Title</TableHead>
            <TableHead>Status</TableHead>
            <TableHead>Updated</TableHead>
            <TableHead className="hidden lg:table-cell">Created by</TableHead>
            <TableHead className="hidden text-right sm:table-cell">Indexed passages</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {documents.map((document) => (
            <TableRow key={document.id}>
              <TableCell className="max-w-[12rem] whitespace-normal sm:max-w-md">
                <Link
                  href={`/dashboard/knowledge/${document.id}`}
                  className="hover:text-primary focus-visible:ring-ring inline-flex items-start gap-2 rounded-sm font-medium outline-none focus-visible:ring-2"
                >
                  <FileText aria-hidden className="text-muted-foreground mt-0.5 size-4 shrink-0" />
                  <span className="break-words">{document.title}</span>
                  <ChevronRight
                    aria-hidden
                    className="text-muted-foreground mt-0.5 size-4 shrink-0"
                  />
                </Link>
                {document.description ? (
                  <p className="text-muted-foreground truncate text-xs">{document.description}</p>
                ) : null}
              </TableCell>
              <TableCell>
                <KnowledgeStatusBadge status={document.status} />
              </TableCell>
              <TableCell className="text-muted-foreground whitespace-nowrap">
                {formatDateTime(document.updatedAt)}
              </TableCell>
              <TableCell className="text-muted-foreground hidden lg:table-cell">
                {document.createdBy?.name ?? document.createdBy?.email ?? "Former member"}
              </TableCell>
              <TableCell className="hidden text-right tabular-nums sm:table-cell">
                {document.status === "PUBLISHED" ? document.chunkCount : "—"}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

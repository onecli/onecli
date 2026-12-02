import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@onecli/ui/components/breadcrumb";
import { Kbd, KbdGroup } from "@onecli/ui/components/kbd";
import {
  Pagination,
  PaginationContent,
  PaginationEllipsis,
  PaginationItem,
  PaginationLink,
  PaginationNext,
  PaginationPrevious,
} from "@onecli/ui/components/pagination";
import { GalleryBlock } from "./gallery-block";
import { StateCell } from "./state-cell";

export const NavigationBlock = () => (
  <GalleryBlock
    name="Breadcrumb, Pagination and Kbd"
    summary="Where you are, paging long lists (659 vaults), and key hints."
  >
    <StateCell state="breadcrumb" wide>
      <Breadcrumb>
        <BreadcrumbList>
          <BreadcrumbItem>
            <BreadcrumbLink href="#tokens">Vaults</BreadcrumbLink>
          </BreadcrumbItem>
          <BreadcrumbSeparator />
          <BreadcrumbItem>
            <BreadcrumbLink href="#tokens">Engineering</BreadcrumbLink>
          </BreadcrumbItem>
          <BreadcrumbSeparator />
          <BreadcrumbItem>
            <BreadcrumbPage>GitHub deploy token</BreadcrumbPage>
          </BreadcrumbItem>
        </BreadcrumbList>
      </Breadcrumb>
    </StateCell>
    <StateCell state="breadcrumb, long name truncates" wide>
      <Breadcrumb>
        <BreadcrumbList className="flex-nowrap">
          <BreadcrumbItem>
            <BreadcrumbLink href="#tokens">Vaults</BreadcrumbLink>
          </BreadcrumbItem>
          <BreadcrumbSeparator />
          <BreadcrumbItem className="min-w-0">
            <BreadcrumbPage className="max-w-56 truncate">
              Platform engineering shared credentials for the staging cluster
            </BreadcrumbPage>
          </BreadcrumbItem>
        </BreadcrumbList>
      </Breadcrumb>
    </StateCell>
    <StateCell state="pagination, middle page" wide>
      <Pagination className="mx-0 w-auto justify-start">
        <PaginationContent>
          <PaginationItem>
            <PaginationPrevious href="#tokens" />
          </PaginationItem>
          <PaginationItem>
            <PaginationLink href="#tokens">1</PaginationLink>
          </PaginationItem>
          <PaginationItem>
            <PaginationEllipsis />
          </PaginationItem>
          <PaginationItem>
            <PaginationLink href="#tokens" isActive>
              14
            </PaginationLink>
          </PaginationItem>
          <PaginationItem>
            <PaginationLink href="#tokens">15</PaginationLink>
          </PaginationItem>
          <PaginationItem>
            <PaginationEllipsis />
          </PaginationItem>
          <PaginationItem>
            <PaginationLink href="#tokens">28</PaginationLink>
          </PaginationItem>
          <PaginationItem>
            <PaginationNext href="#tokens" />
          </PaginationItem>
        </PaginationContent>
      </Pagination>
    </StateCell>
    <StateCell state="pagination, first page (previous off)" wide>
      <Pagination className="mx-0 w-auto justify-start">
        <PaginationContent>
          <PaginationItem>
            <PaginationPrevious
              aria-disabled
              tabIndex={-1}
              className="pointer-events-none opacity-50"
            />
          </PaginationItem>
          <PaginationItem>
            <PaginationLink href="#tokens" isActive>
              1
            </PaginationLink>
          </PaginationItem>
          <PaginationItem>
            <PaginationLink href="#tokens">2</PaginationLink>
          </PaginationItem>
          <PaginationItem>
            <PaginationNext href="#tokens" />
          </PaginationItem>
        </PaginationContent>
      </Pagination>
    </StateCell>
    <StateCell state="kbd">
      <Kbd>⌘K</Kbd>
      <KbdGroup>
        <Kbd>Shift</Kbd>
        <Kbd>Enter</Kbd>
      </KbdGroup>
      <Kbd>Esc</Kbd>
    </StateCell>
  </GalleryBlock>
);
